/**
 * 测验作答、提交确认与讨论回复引擎。
 * 职责：
 *   1. 题块过滤、缓存与多选局部填充追踪
 *   2. AI 调用、结构化致命错误即停与视觉图片截断提示
 *   3. 单选/多选/填空/数字/富文本（上下标公式）作答与校验
 *   4. 提交、二次确认弹窗、卸载式随堂测验确认与定向提示检测
 *   5. 讨论区图文提问与经由 background 同步的已发表去重
 */
(function () {
  'use strict';

  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const MAX_ANSWER_ATTEMPTS = 3;
  const ANSWER_KEY_LIMIT = 800;
  const FAILED_MAP_LIMIT = 400;
  const SHAPE_LOG_LIMIT = 200;
  const EXPECTED_CHOICE_LIMIT = 400;
  const DEFAULT_PERSISTED_DISCUSS_LIMIT = 200;

  const REFUSAL_RE =
    /无法作答|无法回答|题目(内容)?(缺失|不完整|为空)|没有(实际的|真正的)?题目|题干(中)?(只有|为空|缺失)|请(补充|提供)(真正的|完整的)?(题目|问题)/;
  const CONFIRM_TEXT_RE = /^(确定|确认|提交|交卷|确定提交|确认提交|ok|yes)$/i;
  const SUBMITTED_LINE_RE = /^(作业已提交|作业已完成并提交)[。！!]?$/;
  const TOAST_LINE_RE = /^(提交成功|已成功提交)[。！!]?$/;
  const STATUS_MSG_SELECTOR =
    '.ant-message, .ant-notification, .ant-alert, [role="alert"], [role="status"], ' +
    '#toast, [class*="toast" i], [class*="message" i], [class*="notice" i], ' +
    '[class*="tip" i], [class*="status" i], [class*="submit" i], [class*="result" i], ' +
    '[class*="score" i], .u-empty, .j-empty, body > p, body > span, body > div';

  const FATAL_STATUS_CODES = new Set([401, 402, 403, 404]);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function addBoundedSet(set, key, limit) {
    set.add(key);
    if (set.size <= limit) return;
    const keep = [...set].slice(-Math.floor(limit / 2));
    set.clear();
    keep.forEach((k) => set.add(k));
  }

  function setBoundedMap(map, key, value, limit) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size <= limit) return;
    const drop = map.size - Math.floor(limit / 2);
    let i = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++i >= drop) break;
    }
  }

  /** 只留文字，去掉空白、不可见字符和标点，用来比对「答案是不是题干原文」 */
  function squash(s) {
    return String(s || '')
      .replace(/\p{Cf}/gu, '')
      .replace(/\s+/g, '')
      .replace(/[，。、；：？！“”‘’（）《》〈〉【】「」,.;:?!"'()\[\]<>~—-]/g, '');
  }

  /**
   * 判断模型是否把题干原样复述成了答案。
   * 增加长度比下限（>= 0.75），避免把题干中恰好出现过的短答案或首句复述题目的长简答误判为回声。
   */
  function isStemEcho(stem, value) {
    const a = squash(value);
    const s = squash(stem);
    if (a.length < 12 || s.length < 12) return false;
    if (!s.includes(a) && !a.includes(s)) return false;
    const minLen = Math.min(a.length, s.length);
    const maxLen = Math.max(a.length, s.length);
    return minLen / maxLen >= 0.75;
  }

  /**
   * 为 <input type="number"> 提取前导数值（如 "12.5 m/s2" -> "12.5"、"3 cm2" -> "3"、"1.5Ω" -> "1.5"）。
   * 保留分数/比例/多值序列（如 "1/18"、"1:2"、"1, 2"），避免误截断。
   */
  function parseLeadingNumber(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return s;
    if (/^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s)) return s;
    if (/^[+-]?\d+(?:\.\d+)?\s*[\/:：~～,，、\-−]\s*\d/.test(s)) return s;
    const m = s.match(/^([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*(?:[^\d.\s/,:：~～\-−][^,，、;；]*)?$/i);
    return m ? m[1] : s;
  }

  /**
   * 把纯文本数学上下标转为富文本 HTML：
   *   - 上标 ^ 允许跟在字母/数字/括号后（如 e^(-3λt)、x^2）
   *   - 下标 _ 仅允许跟在单个数学变量字母（非多字母代码标识符如 var_1 / utf_8）、log 或右括号后
   */
  function formatRichAnswer(text) {
    const notation =
      /(?:(?<=[\p{L}\p{N})\]])(\^)|(?<=(?:(?<![A-Za-z_])\p{L}|(?<![A-Za-z_])log|[)\]]))(_))(?:\(([^()\r\n]+)\)|([+−-]?(?:\p{L}\d*|\d+))(?![\p{L}\p{N}_]))/gu;
    const scripts = [];
    let html = '';
    let visibleText = '';
    let start = 0;

    for (const match of text.matchAll(notation)) {
      const prefix = text.slice(start, match.index);
      const op = match[1] || match[2];
      const script = match[3] ?? match[4];
      const tag = op === '^' ? 'sup' : 'sub';
      scripts.push({ tag, text: script });
      html += `${escapeHtml(prefix)}<${tag}>${escapeHtml(script)}</${tag}>`;
      visibleText += prefix + script;
      start = match.index + match[0].length;
    }

    if (!scripts.length && !/[\r\n]/.test(text)) return null;
    const tail = text.slice(start);
    html += escapeHtml(tail);
    return {
      html: html
        .split(/\r\n?|\n/)
        .map((line) => `<p>${line || '<br>'}</p>`)
        .join(''),
      text: visibleText + tail,
      scripts
    };
  }

  function createQuizEngine(deps) {
    const Probe = deps.Probe;
    const getSettings = deps.getSettings;
    const addLog = deps.addLog;
    const setAction = deps.setAction;
    const setDiagnostic = deps.setDiagnostic;
    const requestStop = deps.requestStop;
    const getUnitKey = deps.getUnitKey;
    const getUnitId = deps.getUnitId;
    const sendRuntimeMessage = deps.sendRuntimeMessage;
    const findVideoContinueButton = deps.findVideoContinueButton || (() => null);
    const waitFor = deps.waitFor;
    const persistedDiscussLimit =
      Number(deps.maxPersistedDiscussions) || DEFAULT_PERSISTED_DISCUSS_LIMIT;

    const answeredKeys = new Set();
    const persistedDiscussions = new Set();
    const failedAttempts = new Map();
    const shapeLogged = new Set();
    const expectedChoiceAnswers = new Map();
    const knownFallbackRoots = new Set();
    const blockExtractCache = new WeakMap();

    let lastSubmitAt = 0;
    let lastSubmitSignature = '';
    let submitFailures = 0;
    let submitCooldownUntil = 0;
    let submittedUnitKey = null;
    let submittedQuizSignature = null;
    let readyToSubmitUnitKey = null;

    function rememberAnswer(key) {
      addBoundedSet(answeredKeys, key, ANSWER_KEY_LIMIT);
    }

    function resetUnitState() {
      lastSubmitAt = 0;
      lastSubmitSignature = '';
      submitFailures = 0;
      submitCooldownUntil = 0;
      submittedUnitKey = null;
      submittedQuizSignature = null;
      readyToSubmitUnitKey = null;
      expectedChoiceAnswers.clear();
      knownFallbackRoots.clear();
    }

    function resetRunState() {
      resetUnitState();
      answeredKeys.clear();
      failedAttempts.clear();
      shapeLogged.clear();
    }

    function getSubmitState() {
      return {
        submittedUnitKey,
        submittedQuizSignature,
        readyToSubmitUnitKey,
        submitCooldownUntil
      };
    }

    function answerKeyOf(q, unitKey = getUnitKey()) {
      return [
        unitKey,
        q.type,
        q.stem,
        q.options.map((o) => o.text || (o.images || []).join(',')).join('|'),
        (q.stemImages || []).join(','),
        q.blanks.length
      ].join('␟');
    }

    function quizSignatureOf(blocks, unitKey = getUnitKey()) {
      return blocks.map((b) => answerKeyOf(b.q, unitKey)).join('||');
    }

    function fieldHasValue(el) {
      const rich = Probe.isRichText(el);
      if (rich && el.querySelector('img, .ql-formula, video')) return true;
      const value = rich ? el.innerText || el.textContent : el.value;
      return String(value || '')
        .replace(/\p{Cf}/gu, '')
        .trim().length > 0;
    }

    /**
     * 判断题目块是否已完整作答。
     * 多选题若已记录目标答案集，必须目标复选框全部选中才视为已填完，避免半填状态被直接提交。
     */
    function isBlockFilled(b, unitKey = getUnitKey()) {
      if (!b || !b.inputs || !b.inputs.length) return true;
      const hasCheckbox = b.inputs.some((el) => el.type === 'checkbox');
      const hasRadio = b.inputs.some((el) => el.type === 'radio');

      if (hasCheckbox) {
        if (b.q) {
          const key = answerKeyOf(b.q, unitKey);
          if (expectedChoiceAnswers.has(key)) {
            const expected = expectedChoiceAnswers.get(key);
            return expected.length > 0 && expected.every((idx) => !!b.inputs[idx]?.checked);
          }
        }
        return b.inputs.some((el) => el.checked);
      }
      if (hasRadio) return b.inputs.some((el) => el.checked);
      return b.inputs.every(fieldHasValue);
    }

    function blockProblem(q) {
      const isChoice = q.type === 'single' || q.type === 'multi';
      const hasImages =
        (q.stemImages || []).length > 0 ||
        (q.options || []).some((o) => (o.images || []).length > 0);

      if (!q.stem && !hasImages) return '没解析出题干';
      if (isChoice && q.options.length < 2) return `只解析出 ${q.options.length} 个选项`;
      if (!isChoice && q.blanks.length === 0) return '没解析出填空位';
      return '';
    }

    function pruneDisconnectedFallbackRoots() {
      for (const r of knownFallbackRoots) {
        if (!r || !r.isConnected) knownFallbackRoots.delete(r);
      }
    }

    /**
     * 当前页面上真正能作答的题目。
     * 复用预采集的 richTexts，并对同单元内已填完的题块跳过重复克隆解析。
     */
    function answerableBlocks(unitKey = getUnitKey()) {
      const blocks = [];
      const skipped = [];
      const selectors = getSettings()?.selectors || {};
      const customRoot = selectors.quizContainer || '';
      let unrecognized = 0;
      let attachmentOnly = 0;

      pruneDisconnectedFallbackRoots();

      for (const b of Probe.findQuestionBlocks(selectors)) {
        let known = b.root.matches(Probe.QUESTION_ROOT);
        if (!known && customRoot) {
          try {
            known = b.root.matches(customRoot);
          } catch (_) {
            known = false;
          }
        }
        const richTexts = b.richTexts || Probe.collectRichText(b.root);
        if (!b.inputs.length && !richTexts.length) {
          if (Probe.isAttachmentOnly?.(b.root, b.inputs, richTexts)) {
            attachmentOnly++;
          } else if (known) {
            unrecognized++;
          }
          continue;
        }

        let q = b.q;
        if (!q) {
          const cached = blockExtractCache.get(b.root);
          if (
            cached &&
            cached.unitKey === unitKey &&
            cached.inputCount === b.inputs.length &&
            cached.richCount === richTexts.length &&
            cached.q.inputs.every((el) => el.isConnected) &&
            isBlockFilled({ inputs: cached.q.inputs, q: cached.q }, unitKey)
          ) {
            q = cached.q;
          } else {
            q = Probe.extractQuestion(b.root, b.inputs, selectors, richTexts);
            blockExtractCache.set(b.root, {
              unitKey,
              inputCount: b.inputs.length,
              richCount: richTexts.length,
              q
            });
          }
        }

        const problem = blockProblem(q);
        if (problem) {
          if (known) unrecognized++;
          skipped.push(problem);
          continue;
        }

        if (!known) knownFallbackRoots.add(b.root);
        blocks.push({ root: b.root, inputs: q.inputs, q });
      }

      return { blocks, skipped, unrecognized, attachmentOnly };
    }

    function blockShapeOf(root) {
      return [...root.children]
        .slice(0, 6)
        .map((el) => {
          const cls =
            (typeof el.className === 'string' ? el.className : '')
              .split(/\s+/)
              .filter(Boolean)[0] || '';
          const text = Probe.cleanText(el.innerText).slice(0, 16);
          return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}「${text}」`;
        })
        .join(' · ');
    }

    function dumpStructure(root, q, key) {
      if (shapeLogged.has(key)) return;
      addBoundedSet(shapeLogged, key, SHAPE_LOG_LIMIT);
      setDiagnostic(
        `题干（${q.stem.length} 字${q.stemImages?.length ? ` · ${q.stemImages.length} 图` : ''}）：${q.stem.slice(0, 48) || '（空）'}`
      );
      addLog(`发给模型的问题（${q.stem.length} 字）：${q.stem.slice(0, 60) || '（空）'}`, 'err');
      addLog('题目块结构：' + blockShapeOf(root), 'err');
    }

    function isFatalResponse(resp) {
      if (!resp || resp.ok) return false;
      if (resp.fatal === true) return true;
      if (Number.isInteger(resp.status) && FATAL_STATUS_CODES.has(resp.status)) return true;
      return false;
    }

    function handleFatalApiError(resp) {
      const msg = resp?.error || 'AI 接口返回致命错误，请检查设置';
      setDiagnostic(msg);
      addLog('AI 调用中止（不可重试错误）：' + msg, 'err');
      requestStop('已停止：' + msg);
    }

    function allUnfinishedExhausted(unfinished, unitKey = getUnitKey()) {
      if (!unfinished || !unfinished.length) return false;
      return unfinished.every((b) => {
        if (!b.q) return false;
        const key = answerKeyOf(b.q, unitKey);
        return (failedAttempts.get(key) || 0) >= MAX_ANSWER_ATTEMPTS;
      });
    }

    async function answerBlock(root, inputs, preset, canAct, unitKey = getUnitKey()) {
      const selectors = getSettings()?.selectors || {};
      const q = preset || Probe.extractQuestion(root, inputs, selectors);
      const canWrite = () => canAct() && root.isConnected && q.inputs.every((input) => input.isConnected);

      const typeLabel =
        q.type === 'fill' ? '填空' : q.type === 'essay' ? '简答' : q.type === 'multi' ? '多选' : '单选';
      const isChoice = q.type === 'single' || q.type === 'multi';
      const imgPack = Probe.collectQuestionImages(q);
      const images = imgPack.images;

      const problem = blockProblem(q);
      if (problem) {
        addLog(`这道题${problem}，跳过`, 'err');
        return { ok: false, fatal: false };
      }

      const key = answerKeyOf(q, unitKey);
      if (answeredKeys.has(key)) {
        if (isBlockFilled({ inputs: q.inputs, q }, unitKey)) return { ok: false, fatal: false };
        if ((failedAttempts.get(key) || 0) >= MAX_ANSWER_ATTEMPTS) return { ok: false, fatal: false };
        answeredKeys.delete(key);
      } else if ((failedAttempts.get(key) || 0) >= MAX_ANSWER_ATTEMPTS) {
        return { ok: false, fatal: false };
      }

      const preview = q.stem ? q.stem.slice(0, 20) + (q.stem.length > 20 ? '…' : '') : '图片题';
      setAction(`问 AI（${typeLabel}）：` + preview);
      if (images.length) {
        addLog(`这道${typeLabel}题有 ${images.length} 张图片，转视觉识别`);
        if (imgPack.truncatedStem > 0 || imgPack.truncatedOptions > 0) {
          const parts = [];
          if (imgPack.truncatedStem > 0) parts.push(`题干图略去 ${imgPack.truncatedStem} 张`);
          if (imgPack.truncatedOptions > 0) parts.push(`选项图略去 ${imgPack.truncatedOptions} 张`);
          addLog(`单题图片超过 ${Probe.MAX_IMAGES_PER_QUESTION} 张上限（共 ${imgPack.totalAvailable} 张），${parts.join('、')}`, 'err');
        }
      }

      const fail = (reason, finalNote = '') => {
        const n = (failedAttempts.get(key) || 0) + 1;
        setBoundedMap(failedAttempts, key, n, FAILED_MAP_LIMIT);
        addLog(`${reason}（第 ${n} 次）`, 'err');
        if (finalNote) {
          setBoundedMap(failedAttempts, key, MAX_ANSWER_ATTEMPTS, FAILED_MAP_LIMIT);
          rememberAnswer(key);
          addLog(finalNote, 'err');
        } else if (n >= MAX_ANSWER_ATTEMPTS) {
          rememberAnswer(key);
          addLog('这道题连续失败 3 次，先跳过', 'err');
        }
        return { ok: false, fatal: false };
      };

      let resp;
      try {
        resp = await sendRuntimeMessage({
          type: 'ASK_AI',
          payload: {
            question: q.stem,
            options: q.options.map((o) => ({ index: o.index, text: o.text })),
            images,
            type: q.type,
            blankCount: q.blanks.length
          }
        });
      } catch (e) {
        if (!canWrite()) return { ok: false, fatal: false };
        return fail('消息发送失败：' + (e?.message || String(e)));
      }

      if (!canWrite() || !getSettings()?.autoAnswer) return { ok: false, fatal: false };
      if (isBlockFilled({ inputs: q.inputs, q }, unitKey)) return { ok: false, fatal: false };

      if (!resp?.ok) {
        if (isFatalResponse(resp)) {
          handleFatalApiError(resp);
          return { ok: false, fatal: true };
        }
        return fail('AI 调用失败：' + (resp?.error || '未知错误'));
      }

      const outcome = isChoice
        ? await applyChoice(q, resp, canWrite, key)
        : await applyBlank(q, resp, canWrite);
      if (!canWrite()) return { ok: false, fatal: false };

      if (outcome !== true) {
        if (!isChoice) dumpStructure(root, q, key);
        if (outcome === 'echo') {
          return fail('AI 返回的是题干原文，不是答案', '这道题 AI 只会复述题干，先跳过');
        }
        if (outcome === 'refuse') {
          return fail('AI 说题干里没有题目，不是答案', 'AI 认为题干里没有题目，先跳过，请检查页面');
        }
        return fail('答案没能填进页面');
      }

      failedAttempts.delete(key);
      rememberAnswer(key);
      addLog(`已作答${resp.reason ? ' · ' + resp.reason : ''}`, 'ok');
      return { ok: true, fatal: false };
    }

    async function applyChoice(q, resp, canWrite, key) {
      const valid = new Set(q.options.map((o) => o.index));
      const picked = [...new Set((resp.answer || []).filter((i) => valid.has(i)))];
      if (!picked.length) {
        addLog('AI 返回的下标无效', 'err');
        return false;
      }

      if (q.type === 'multi' && key) {
        setBoundedMap(expectedChoiceAnswers, key, picked, EXPECTED_CHOICE_LIMIT);
      }

      const optByIndex = new Map(q.options.map((o) => [o.index, o]));

      for (const i of picked) {
        if (!canWrite()) return false;
        const input = q.inputs[i];
        if (!input || input.checked) continue;

        input.click();
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(100);

        if (!canWrite()) return false;
        if (!input.checked) {
          // 隐藏原生控件的点击被拦截时，尝试点击对应的可见选项标签
          const opt = optByIndex.get(i);
          const fallbackLabel =
            (opt?.label && opt.label !== input && Probe.isVisible(opt.label) && opt.label) ||
            [...(input.labels || [])].find((l) => Probe.isVisible(l));
          if (fallbackLabel) {
            fallbackLabel.click();
            await sleep(120);
          }
        }
      }

      const inputs = picked.map((i) => q.inputs[i]).filter(Boolean);
      if (!inputs.length) {
        addLog('AI 给的下标找不到对应的选项元素', 'err');
        return false;
      }

      const isRadio = inputs[0].type === 'radio';
      const isChecked = () =>
        isRadio ? inputs[inputs.length - 1].checked : inputs.every((el) => el.checked);

      if (!isChecked()) {
        await sleep(300);
        if (!isChecked()) {
          addLog('点选后选项没有变成选中状态，可能被页面拦掉了', 'err');
          return false;
        }
      }

      addLog('选中 ' + picked.map((i) => LETTERS[i] || i).join(', '));
      return true;
    }

    async function applyBlank(q, resp, canWrite) {
      let answers = resp.answers;
      if (!Array.isArray(answers)) answers = resp.answer != null ? [resp.answer] : [];
      answers = answers.map((a) => String(a).trim()).filter(Boolean);

      if (!answers.length) {
        addLog(`AI 没有返回可用答案${resp.reason ? '（' + resp.reason + '）' : ''}`, 'err');
        return false;
      }

      if (answers.every((a) => isStemEcho(q.stem, a))) {
        addLog('AI 把题干原样抄回来了，这不是答案，这次不填', 'err');
        return 'echo';
      }

      const refused = answers.find((a) => a.length < 160 && REFUSAL_RE.test(a));
      if (refused) {
        addLog(`AI 没答题，只说「${refused.slice(0, 40)}」，这次不填`, 'err');
        return 'refuse';
      }

      let allOk = true;

      for (let i = 0; i < q.blanks.length; i++) {
        if (!canWrite()) return false;
        let value;

        if (q.blanks.length === 1 && answers.length > 1) {
          value = answers.join('，');
        } else {
          value = answers[i] ?? '';
        }

        const el = q.blanks[i];
        if (fieldHasValue(el)) continue;
        if (!String(value).trim()) return false;
        const ok = await fillTextField(el, value, canWrite);
        if (!canWrite()) return false;
        if (!ok) {
          allOk = false;
          addLog(`第 ${i + 1} 个空没填进去（${describeField(el)}）`, 'err');
        }
        await sleep(150);
      }

      if (allOk) addLog('填入：' + answers.join(' / '));
      return allOk;
    }

    function describeField(el) {
      const tag = String(el.tagName || '').toLowerCase();
      const firstClass =
        typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean)[0] : '';
      const flags = [el.readOnly ? '只读' : '', el.disabled ? '禁用' : ''].filter(Boolean).join('/');
      const now = String(el.value ?? el.textContent ?? '').slice(0, 20);
      return `${tag}${firstClass ? '.' + firstClass : ''}${flags ? ' ' + flags : ''}，当前值「${now}」`;
    }

    function replaceEditorSelection(el, command, value) {
      if (el !== document.activeElement && !el.contains(document.activeElement)) return false;
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return document.execCommand(command, false, value);
      } catch (_) {
        return false;
      }
    }

    function dispatchBlur(el) {
      try {
        el.dispatchEvent(new FocusEvent('blur', { bubbles: false }));
        el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      } catch (_) {
        el.dispatchEvent(new Event('blur'));
      }
      el.blur?.();
    }

    function writeRichFallback(el, text) {
      const html = text
        .split(/\r\n?|\n/)
        .map((line) => `<p>${escapeHtml(line) || '<br>'}</p>`)
        .join('');
      el.innerHTML = html;
      try {
        el.dispatchEvent(
          new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
        );
      } catch (_) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    /**
     * 富文本答题框填值（作业、主观题、讨论区）。
     * norm() 经 Probe.cleanText 剥离 \p{Cf} 零宽字符，并在兜底写入后派发 InputEvent + blur。
     */
    async function fillRichText(el, value, canWrite) {
      const text = String(value ?? '').trim();
      if (!text) return false;

      const norm = (s) => Probe.cleanText(s);
      const readBack = () => norm(el.innerText || el.textContent);

      el.focus?.();
      await sleep(60);
      if (!canWrite() || fieldHasValue(el)) return false;

      const formatted = formatRichAnswer(text);
      if (formatted && replaceEditorSelection(el, 'insertHTML', formatted.html)) {
        await sleep(120);
        if (!canWrite()) return false;
        const scripts = [...el.querySelectorAll('sup, sub')];
        if (
          readBack() === norm(formatted.text) &&
          scripts.length === formatted.scripts.length &&
          scripts.every(
            (node, i) =>
              node.localName === formatted.scripts[i].tag &&
              Probe.cleanText(node.textContent) === Probe.cleanText(formatted.scripts[i].text)
          )
        ) {
          dispatchBlur(el);
          return true;
        }
        addLog('编辑器未保留公式排版，改用原始文本');
      }

      if (readBack() === norm(text)) {
        dispatchBlur(el);
        return true;
      }

      const inserted = replaceEditorSelection(el, 'insertText', text);
      await sleep(120);
      if (!canWrite()) return false;

      if (!inserted || readBack() !== norm(text)) {
        writeRichFallback(el, text);
        await sleep(200);
        if (!canWrite()) return false;
      }

      if (readBack() !== norm(text)) {
        await sleep(350);
        if (!canWrite()) return false;
        if (readBack() !== norm(text)) {
          writeRichFallback(el, text);
          await sleep(150);
          if (!canWrite()) return false;
        }
      }

      const ok = readBack() === norm(text);
      if (ok) dispatchBlur(el);
      return ok;
    }

    function valueMatches(el, expected) {
      if (el.value === expected) return true;
      if (el.type === 'number' && el.value !== '') {
        const a = Number(el.value);
        const b = Number(expected);
        if (Number.isFinite(a) && Number.isFinite(b) && a === b) return true;
      }
      return false;
    }

    async function fillTextField(el, value, canWrite) {
      const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
      if (!isField) {
        return fillRichText(el, value, canWrite);
      }

      if (el.readOnly || el.disabled) return false;

      let targetValue = String(value ?? '').trim();
      if (el.type === 'number') {
        targetValue = parseLeadingNumber(targetValue);
      }

      el.focus();
      await sleep(60);
      if (!canWrite() || fieldHasValue(el)) return false;

      const focused = document.activeElement === el;

      // 1. 优先尝试原生选中 + execCommand
      let selected = false;
      if (focused) {
        try {
          el.select();
          selected = true;
        } catch (_) {
          selected = false;
        }
      }

      let inserted = false;
      if (selected) {
        try {
          inserted = document.execCommand('insertText', false, targetValue);
        } catch (_) {
          inserted = false;
        }
      }

      await sleep(80);
      if (!canWrite()) return false;

      let usedFallback = false;

      // 2. execCommand 未生效则走原生 value setter + input/change
      if (!inserted || !valueMatches(el, targetValue)) {
        usedFallback = true;
        setNativeValue(el, targetValue);
        await sleep(120);
        if (!canWrite()) return false;
      }

      // 3. 仍未生效再补发键盘与变更事件
      if (!valueMatches(el, targetValue)) {
        usedFallback = true;
        el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(120);
        if (!canWrite()) return false;
      }

      // 4. 针对受控组件做稳定回读校验，并在回写后再次确认与派发 blur
      if (usedFallback || !valueMatches(el, targetValue)) {
        await sleep(valueMatches(el, targetValue) ? 160 : 360);
        if (!canWrite()) return false;
        if (!valueMatches(el, targetValue)) {
          setNativeValue(el, targetValue);
          await sleep(180);
          if (!canWrite()) return false;
        }
      }

      if (valueMatches(el, targetValue)) {
        dispatchBlur(el);
        await sleep(40);
        if (!canWrite()) return false;
        return valueMatches(el, targetValue);
      }

      return false;
    }

    function setNativeValue(el, value) {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function elementMatchesSubmittedMsg(el, includeToast) {
      if (!el || el.id === '__mooc_helper_host__') return false;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return false;
      const raw = el.textContent || '';
      if (!raw || raw.length > 4000) return false;
      if (!/作业已提交|作业已完成并提交|提交成功|已成功提交/.test(raw)) return false;
      if (!Probe.isVisible(el)) return false;
      const lines = (el.innerText || raw)
        .split(/\r?\n/)
        .map((line) => Probe.cleanText(line))
        .filter(Boolean);
      return (
        lines.some((line) => SUBMITTED_LINE_RE.test(line)) ||
        (includeToast && lines.some((line) => TOAST_LINE_RE.test(line)))
      );
    }

    function hasSubmittedMessage(includeToast = false) {
      const body = document.body;
      if (!body) return false;

      // 先用不触发布局回流的 textContent 做快速排除
      const quick = body.textContent || '';
      if (!/作业已提交|作业已完成并提交/.test(quick) && (!includeToast || !/提交成功|已成功提交/.test(quick))) {
        return false;
      }

      const targeted = document.querySelectorAll(STATUS_MSG_SELECTOR);
      for (const el of targeted) {
        if (elementMatchesSubmittedMsg(el, includeToast)) return true;
      }

      // 低开销叶子节点兜底，避免整页 document.body.innerText 回流
      const leaves = body.querySelectorAll('p, span, div, h1, h2, h3, h4');
      for (const el of leaves) {
        if (el.childElementCount > 0) continue;
        const text = Probe.cleanText(el.textContent);
        if (!text || text.length > 32) continue;
        const hit =
          SUBMITTED_LINE_RE.test(text) || (includeToast && TOAST_LINE_RE.test(text));
        if (hit && Probe.isVisible(el)) return true;
      }
      return false;
    }

    function collectTrackedQuizRoots() {
      const customSel = getSettings()?.selectors?.quizContainer;
      const rootSet = new Set();
      if (customSel) {
        try {
          document.querySelectorAll(customSel).forEach((el) => {
            if (Probe.isVisible(el)) rootSet.add(el);
          });
        } catch (_) {
          /* ignore */
        }
      }
      document.querySelectorAll(Probe.QUESTION_ROOT).forEach((el) => {
        if (Probe.isVisible(el)) rootSet.add(el);
      });
      pruneDisconnectedFallbackRoots();
      for (const r of knownFallbackRoots) {
        if (Probe.isVisible(r)) rootSet.add(r);
      }
      return [...rootSet];
    }

    /** 已提交要有页面提供的状态信号，覆盖平台容器与启发式兜底题块。 */
    function isQuizSubmitted(includeToast = false) {
      const roots = collectTrackedQuizRoots();
      if (
        roots.some(
          (root) =>
            Probe.collectRichText(root).length ||
            Probe.collectInputs(root).some((el) => !el.readOnly)
        )
      ) {
        return hasSubmittedMessage(includeToast);
      }
      if ([...document.querySelectorAll('.j-replay')].some(Probe.isVisible)) return true;
      return (
        hasSubmittedMessage(includeToast) ||
        roots.some((root) => /^(正确答案|答案解析)\s*[：:]?/m.test(root.innerText || ''))
      );
    }

    function findDialogConfirmButton(excludeBtn = null) {
      const customQuizSel = getSettings()?.selectors?.quizContainer;
      const quizSel = customQuizSel ? `${customQuizSel}, ${Probe.QUESTION_ROOT}` : Probe.QUESTION_ROOT;
      pruneDisconnectedFallbackRoots();

      const boxes = [
        ...document.querySelectorAll(
          '.ant-modal, .ant-modal-body, [role="dialog"], .ui-dialog, .m-dialog, [class*="dialog"], [class*="Dialog"], [class*="modal"], [class*="Modal"]'
        )
      ].filter(Probe.isVisible);

      for (const box of boxes) {
        try {
          if (box.querySelector(quizSel)) continue;
        } catch (_) {
          if (box.querySelector(Probe.QUESTION_ROOT)) continue;
        }
        let containsFallback = false;
        for (const r of knownFallbackRoots) {
          if (box === r || box.contains(r)) {
            containsFallback = true;
            break;
          }
        }
        if (containsFallback) continue;

        if (!/提交|交卷/.test(box.innerText || '')) continue;
        const btns = [...box.querySelectorAll('button, a, [role="button"], .u-btn, .ant-btn')].filter(
          (el) =>
            el !== excludeBtn &&
            Probe.isVisible(el) &&
            !el.disabled &&
            el.getAttribute('aria-disabled') !== 'true'
        );

        const isPrimary = (el) => /primary/.test(typeof el.className === 'string' ? el.className : '');
        const matches = (el) => CONFIRM_TEXT_RE.test(Probe.cleanText(el.innerText));

        const primary = btns.find((el) => isPrimary(el) && matches(el));
        if (primary) return primary;

        const hit = btns.find(matches);
        if (hit) return hit;
      }
      return null;
    }

    function countPending(blocks, unitKey = getUnitKey()) {
      const pending = blocks.filter((b) => !isBlockFilled(b, unitKey));
      return {
        pending: pending.length,
        samples: pending.map((b) => Probe.cleanText(b.root.innerText).slice(0, 16))
      };
    }

    async function maybeSubmit(canAct, unitKey = getUnitKey()) {
      const canSubmit = () => canAct() && getSettings()?.autoSubmit;
      if (!canSubmit() || isQuizSubmitted()) return false;
      if (Date.now() < submitCooldownUntil) return false;

      const { blocks, unrecognized, attachmentOnly } = answerableBlocks(unitKey);
      if (!blocks.length || unrecognized || attachmentOnly) return false;
      const quizSignature = quizSignatureOf(blocks, unitKey);
      if (lastSubmitSignature === quizSignature && Date.now() - lastSubmitAt < 30000) return false;

      const { pending, samples } = countPending(blocks, unitKey);
      if (pending > 0) {
        addLog(`还有 ${pending} 道题没填上答案，先不提交：${samples.join('、')}`, 'err');
        return false;
      }

      const btn = Probe.findSubmitButton(getSettings()?.selectors || {});
      if (!btn) return false;
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      if (findDialogConfirmButton(btn)) return false;

      const mayUseToast = !hasSubmittedMessage(true);
      lastSubmitAt = Date.now();
      lastSubmitSignature = quizSignature;
      btn.click();
      addLog('已点击提交按钮，等待确认');
      await sleep(1200);

      for (let i = 0; i < 3; i++) {
        if (!canSubmit()) return false;
        const confirm = findDialogConfirmButton(btn);
        if (!confirm) break;
        confirm.click();
        addLog('已点掉确认弹窗', 'ok');
        await sleep(1000);
      }

      const finished = await waitFor(() => {
        if (!canSubmit()) return true;
        if (isQuizSubmitted(mayUseToast)) return true;
        if (findVideoContinueButton()) return true;

        // 1. 题目仍在页面上但全部控件已锁定
        const allLocked = blocks.every(({ inputs }) =>
          inputs.every(
            (el) =>
              el.isConnected &&
              (el.disabled ||
                el.readOnly ||
                (el.hasAttribute('contenteditable') && !Probe.isRichText(el)))
          )
        );
        if (allLocked) return true;

        // 2. 随堂测验弹窗或 SPA 测验块在提交后整体卸载（同 unitKey 且未重新渲染相同未完成题）
        const allDisconnected = blocks.every(({ root }) => !root.isConnected);
        if (allDisconnected && getUnitKey() === unitKey) {
          const cur = answerableBlocks(unitKey);
          if (!cur.blocks.length) return true;
          if (quizSignatureOf(cur.blocks, unitKey) !== quizSignature) return true;
        }
        return false;
      }, 8000, 600);

      if (!canSubmit()) return false;
      if (finished) {
        lastSubmitAt = 0;
        lastSubmitSignature = '';
        submitFailures = 0;
        submittedUnitKey = unitKey;
        submittedQuizSignature = quizSignature;
        addLog('提交成功', 'ok');
        return true;
      }

      lastSubmitAt = 0;
      lastSubmitSignature = '';
      submitFailures++;
      addLog('点了提交但没检测到提交结果，下一轮重试', 'err');

      if (submitFailures >= 3) {
        submitFailures = 0;
        submitCooldownUntil = Date.now() + 5 * 60000;
        addLog('连续 3 次提交没反应，暂停 5 分钟再试。可能是页面结构变了，建议手动看一眼', 'err');
      }
      return false;
    }

    async function workOnQuiz(unit, canAct, unitKey = getUnitKey()) {
      let did = false;
      for (const block of unit.unfinished) {
        if (!canAct() || !getSettings()?.autoAnswer) return { did, fatal: false };
        if (isBlockFilled(block, unitKey)) continue;
        const res = await answerBlock(block.root, block.inputs, block.q, canAct, unitKey);
        if (res.fatal) return { did, fatal: true };
        if (res.ok) {
          readyToSubmitUnitKey = unitKey;
          did = true;
        }
        await sleep(300);
      }

      if (readyToSubmitUnitKey === unitKey && (did || !unit.unfinished.length)) {
        const submitted = await maybeSubmit(canAct, unitKey);
        return { did: did || submitted, fatal: false };
      }
      return { did, fatal: false };
    }

    // ---------------------------------------------------------------- 讨论区

    function findDiscussionEditor(root) {
      return Probe.collectRichText(root).find((el) => el.matches('.ql-editor'));
    }

    function findDiscussion() {
      for (const root of document.querySelectorAll('.j-unitct')) {
        if (!Probe.isVisible(root)) continue;
        const editor = findDiscussionEditor(root);
        const replyBtn = root.querySelector('.j-replyBtn');
        const publishBtn = root.querySelector('.j-edit-btn');
        if (!Probe.isVisible(replyBtn) && !Probe.isVisible(publishBtn)) continue;
        if (!editor && !Probe.isVisible(replyBtn)) continue;
        return { root, editor, replyBtn };
      }
      return null;
    }

    function discussionTopic(root) {
      let text = Probe.cleanText(root.innerText);
      const cut = text.search(/共\s*\d+\s*个回复/);
      if (cut > 0) text = text.slice(0, cut);
      text = text.replace(/关注|举报|回复时间|投票数/g, ' ');
      return Probe.cleanText(text).slice(0, 300);
    }

    /** 提取讨论题干中的可见图片（排除楼层回复列表与编辑器工具栏） */
    function discussionImagesOf(root) {
      if (!root) return [];
      const urls = [];
      const seen = new Set();
      const skipSel =
        '.replies, .j-replyList, .j-cmtlist, [class*="replyList" i], [class*="comment" i], ' +
        '.ql-toolbar, .w-e-toolbar, [role="toolbar"], [contenteditable="true" i], [contenteditable=""]';
      for (const img of root.querySelectorAll('img')) {
        if (img.closest(skipSel)) continue;
        const subUrls = Probe.imageUrlsOf(img);
        for (const u of subUrls) {
          if (seen.has(u)) continue;
          seen.add(u);
          urls.push(u);
        }
      }
      const capped = urls.slice(0, Probe.MAX_IMAGES_PER_QUESTION);
      return capped.map((url, i) => ({
        url,
        label: capped.length > 1 ? `讨论题图片 ${i + 1}` : '讨论题图片'
      }));
    }

    function discussionKeyOf(topic) {
      const unitId = getUnitId();
      return 'disc:' + (unitId || String(topic || '').slice(0, 80));
    }

    /** 统一计算讨论题去重 key，兼容纯文字与无 cid/id 的纯图片讨论 */
    function discussionKeyForRoot(root, precomputedTopic = null, precomputedImages = null) {
      if (!root) return '';
      const unitId = getUnitId();
      if (unitId) return 'disc:' + unitId;
      const topic = precomputedTopic !== null ? precomputedTopic : discussionTopic(root);
      if (topic.length >= 4) return 'disc:' + topic.slice(0, 80);
      const images = precomputedImages !== null ? precomputedImages : discussionImagesOf(root);
      const imgSig = images.map((i) => i.url).join(',');
      const fallback = imgSig || topic;
      return fallback ? 'disc:' + fallback.slice(0, 240) : '';
    }

    async function loadPersistedDiscussions() {
      try {
        const res = await sendRuntimeMessage({ type: 'GET_PUBLISHED_DISCUSSIONS' });
        if (res?.ok && Array.isArray(res.keys)) {
          res.keys.forEach((k) => persistedDiscussions.add(k));
        }
      } catch (_) {
        /* 后台未提供或独立测试夹具环境时安全忽略 */
      }
    }

    function rememberPublishedDiscussion(key) {
      rememberAnswer(key);
      persistedDiscussions.add(key);
      if (persistedDiscussions.size > persistedDiscussLimit) {
        const keep = [...persistedDiscussions].slice(-persistedDiscussLimit);
        persistedDiscussions.clear();
        keep.forEach((k) => persistedDiscussions.add(k));
      }
      sendRuntimeMessage({ type: 'MARK_PUBLISHED_DISCUSSION', key })
        .then((res) => {
          if (res?.ok && Array.isArray(res.keys)) {
            persistedDiscussions.clear();
            res.keys.forEach((k) => persistedDiscussions.add(k));
          }
        })
        .catch(() => {});
    }

    function isDiscussionDone(key) {
      return answeredKeys.has(key) || persistedDiscussions.has(key);
    }

    function isDiscussionExhausted(root) {
      if (!root) return false;
      const key = discussionKeyForRoot(root);
      if (!key) return false;
      return (failedAttempts.get(key) || 0) >= MAX_ANSWER_ATTEMPTS;
    }

    function hasDraft(editor) {
      return !!editor && fieldHasValue(editor);
    }

    async function handleDiscussion(canAct) {
      const d = findDiscussion();
      if (!d || !canAct()) return { acted: false, fatal: false };

      const topic = discussionTopic(d.root);
      const images = discussionImagesOf(d.root);
      if ((!topic || topic.length < 4) && !images.length) return { acted: false, fatal: false };

      const key = discussionKeyForRoot(d.root, topic, images);
      if (!key) return { acted: false, fatal: false };
      if (isDiscussionDone(key)) return { acted: false, fatal: false };
      if ((failedAttempts.get(key) || 0) >= MAX_ANSWER_ATTEMPTS) return { acted: false, fatal: false };

      const fail = (message) => {
        const attempts = (failedAttempts.get(key) || 0) + 1;
        setBoundedMap(failedAttempts, key, attempts, FAILED_MAP_LIMIT);
        addLog(attempts >= MAX_ANSWER_ATTEMPTS ? `${message}，已停止重试` : message, 'err');
        return { acted: false, fatal: false };
      };

      if (hasDraft(d.editor)) {
        addLog('讨论编辑器里已经有内容，跳过');
        return { acted: false, fatal: false };
      }

      const preview = topic ? topic.slice(0, 20) + (topic.length > 20 ? '…' : '') : '图片讨论题';
      setAction('问 AI（讨论）：' + preview);
      if (images.length) addLog(`这道讨论题包含 ${images.length} 张图片，转视觉识别`);

      let resp;
      try {
        const payload = { question: topic, type: 'discuss' };
        if (images.length) payload.images = images;
        resp = await sendRuntimeMessage({ type: 'ASK_AI', payload });
      } catch (e) {
        if (!canAct()) return { acted: false, fatal: false };
        return fail('消息发送失败：' + (e?.message || String(e)));
      }

      if (!canAct() || !d.root.isConnected || !getSettings()?.autoAnswer) {
        return { acted: false, fatal: false };
      }
      if (!resp?.ok) {
        if (isFatalResponse(resp)) {
          handleFatalApiError(resp);
          return { acted: false, fatal: true };
        }
        return fail('AI 调用失败：' + (resp?.error || '未知错误'));
      }

      const answer = String(resp.answer || '').trim();
      if (!answer) {
        return fail('AI 没返回讨论内容');
      }

      let editor = findDiscussionEditor(d.root);
      if (!editor) {
        if (Probe.isVisible(d.replyBtn)) {
          d.replyBtn.click();
          await sleep(1000);
        }
        editor = findDiscussionEditor(d.root);
      }

      if (!canAct() || !d.root.isConnected) return { acted: false, fatal: false };
      if (!Probe.isVisible(editor) || !Probe.isRichText(editor)) {
        return fail('找不到讨论编辑器');
      }

      if (hasDraft(editor)) {
        return { acted: false, fatal: false };
      }

      const canWrite = () => canAct() && editor.isConnected && getSettings()?.autoAnswer;
      const filled = await fillRichText(editor, answer, canWrite);
      if (!canWrite()) return { acted: false, fatal: false };
      if (!filled) return fail('讨论内容未能写入编辑器');
      addLog('讨论回复已填入：' + answer.slice(0, 40), 'ok');

      if (!getSettings()?.autoPublishDiscussion) {
        requestStop('讨论回复已填入，请检查后手动点「发表回复」');
        return { acted: true, fatal: false };
      }

      const btn = d.root.querySelector('.j-edit-btn');
      if (!Probe.isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') {
        addLog('找不到「发表回复」按钮，草稿已留在编辑器里', 'err');
        return { acted: true, fatal: false };
      }

      btn.click();
      addLog('已点击「发表回复」，等待平台确认', 'ok');

      const published = await waitFor(() => {
        if (!canAct()) return true;
        const ed = findDiscussionEditor(d.root);
        return !ed || !hasDraft(ed);
      }, 8000, 500);

      if (!canAct()) return { acted: false, fatal: false };
      if (published) {
        failedAttempts.delete(key);
        rememberPublishedDiscussion(key);
        addLog('讨论回复已发布', 'ok');
      } else {
        addLog('点了发表但编辑器没清空，可能没成功，请看一眼页面', 'err');
      }

      return { acted: true, fatal: false };
    }

    return {
      resetUnitState,
      resetRunState,
      getSubmitState,
      answerKeyOf,
      quizSignatureOf,
      fieldHasValue,
      isBlockFilled,
      blockProblem,
      answerableBlocks,
      blockShapeOf,
      allUnfinishedExhausted,
      isQuizSubmitted,
      workOnQuiz,
      maybeSubmit,
      findDiscussion,
      discussionTopic,
      discussionKeyOf,
      discussionKeyForRoot,
      loadPersistedDiscussions,
      isDiscussionDone,
      isDiscussionExhausted,
      hasDraft,
      handleDiscussion
    };
  }

  globalThis.__moocQuizEngine = {
    MAX_ANSWER_ATTEMPTS,
    isStemEcho,
    formatRichAnswer,
    parseLeadingNumber,
    createQuizEngine
  };
})();
