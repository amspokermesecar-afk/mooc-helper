'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const probeSource = fs.readFileSync(path.join(__dirname, '../content/probe-core.js'), 'utf8');
const quizSource = fs.readFileSync(path.join(__dirname, '../content/quiz-engine.js'), 'utf8');

function loadPureHelpers() {
  const ctx = vm.createContext({
    WeakMap,
    Set,
    Map,
    URL,
    setTimeout,
    clearTimeout
  });
  ctx.globalThis = ctx;
  vm.runInContext(probeSource, ctx, { filename: 'content/probe-core.js' });
  vm.runInContext(quizSource, ctx, { filename: 'content/quiz-engine.js' });
  return {
    Probe: ctx.__MoocProbe,
    Quiz: ctx.__moocQuizEngine
  };
}

const { Probe, Quiz } = loadPureHelpers();

test('Probe.cleanText 清理零宽不可见字符、折叠空白并安全处理空值', () => {
  assert.equal(Probe.cleanText('  \u200bHello\u200e   \n\t World\ufeff  '), 'Hello World');
  assert.equal(Probe.cleanText('\u200b\u200c\u200d'), '');
  assert.equal(Probe.cleanText(null), '');
  assert.equal(Probe.cleanText(undefined), '');
  assert.equal(Probe.cleanText(123), '123');
});

test('Quiz.isStemEcho 长度比例阈值防止误杀合法短答案与长解析', () => {
  const stem = '请简述上传附件支持的常见文件格式与单个文件大小限制说明';

  // 高度复述题干原文（仅标点/空白/零宽差异）-> 拦截
  assert.equal(Quiz.isStemEcho(stem, '请简述上传附件支持的常见文件格式与单个文件大小限制说明。'), true);
  assert.equal(Quiz.isStemEcho(stem, '请简述\u200b上传附件支持的常见文件格式与单个文件大小限制说明'), true);

  // 题干里恰好出现过的合法较短答案（长度比 < 0.75）-> 放行
  const longStem = '在同步时序逻辑电路设计中，若要求触发器状态稳定切换，时钟边沿有效触发方式应满足什么基本约束条件？';
  assert.equal(Quiz.isStemEcho(longStem, '同步时序逻辑电路设计要求'), false);

  // 首句复述题干后紧跟完整解答的长简答（长度比 < 0.75）-> 放行
  const shortStem = '简述基尔霍夫电流定律的基本内容';
  const detailedAnswer =
    '简述基尔霍夫电流定律的基本内容：在集总参数电路中，任意时刻对任一节点，所有支路电流的代数和恒等于零，它体现了电荷守恒原理。';
  assert.equal(Quiz.isStemEcho(shortStem, detailedAnswer), false);

  // 过短文本（去标点后不足 12 字）-> 不误判
  assert.equal(Quiz.isStemEcho('欧姆定律公式是什么', '欧姆定律公式是什么'), false);
});

test('Quiz.formatRichAnswer 保留 var_1/utf_8 等代码标识符，同时正确排版数学上下标', () => {
  // 单行纯代码标识符：不应被转成 <sub>，直接返回 null 走纯文本
  for (const code of ['var_1', 'utf_8', 'a_b_c', 'max_val_2', 'HTTP_200', 'user_name_1 = 42']) {
    assert.equal(Quiz.formatRichAnswer(code), null, `should preserve code identifier: ${code}`);
  }

  // 多行含代码标识符时，分行排版但保留字面下划线、不生成 <sub>
  const multiCode = Quiz.formatRichAnswer('编码使用 utf_8 格式。\n变量名为 var_1。');
  assert.ok(multiCode);
  assert.equal(multiCode.scripts.length, 0);
  assert.equal(multiCode.html, '<p>编码使用 utf_8 格式。</p><p>变量名为 var_1。</p>');

  // 真实数学公式上下标 + 不等号 HTML 转义
  const math = Quiz.formatRichAnswer('T = min(X_1, X_2, X_3)。\nF_T(t) = 1 - e^(-3λt)，t >= 0。\n当 t < 0 时，F_T(t) = 0。');
  assert.ok(math);
  assert.deepEqual(
    Array.from(math.scripts, (s) => `${s.tag}:${s.text}`),
    ['sub:1', 'sub:2', 'sub:3', 'sub:T', 'sup:-3λt', 'sub:T']
  );
  assert.ok(math.html.includes('X<sub>1</sub>'));
  assert.ok(math.html.includes('F<sub>T</sub>(t) = 1 - e<sup>-3λt</sup>'));
  assert.ok(math.html.includes('t &lt; 0'));

  // log 下标与括号上标
  const logExpr = Quiz.formatRichAnswer('log_2(8) = 3 且 (a+b)^2 = a^2 + 2ab + b^2');
  assert.ok(logExpr);
  assert.deepEqual(
    Array.from(logExpr.scripts, (s) => `${s.tag}:${s.text}`),
    ['sub:2', 'sup:2', 'sup:2', 'sup:2']
  );
  assert.ok(logExpr.html.includes('log<sub>2</sub>(8)'));
  assert.ok(logExpr.html.includes('(a+b)<sup>2</sup>'));
});

test('Quiz.parseLeadingNumber 提取带单位数值（如 12.5 m/s2），并保留分数/比例（如 1/18）', () => {
  assert.equal(Quiz.parseLeadingNumber('12.5 m/s2'), '12.5');
  assert.equal(Quiz.parseLeadingNumber('3 cm2'), '3');
  assert.equal(Quiz.parseLeadingNumber('1.5Ω'), '1.5');
  assert.equal(Quiz.parseLeadingNumber('-4.2e-3 V'), '-4.2e-3');
  assert.equal(Quiz.parseLeadingNumber('42'), '42');
  assert.equal(Quiz.parseLeadingNumber('  +0.25 kΩ  '), '+0.25');

  // 保留分数、比例、区间、多值列表不被截断
  assert.equal(Quiz.parseLeadingNumber('1/18'), '1/18');
  assert.equal(Quiz.parseLeadingNumber('1:2'), '1:2');
  assert.equal(Quiz.parseLeadingNumber('1, 2'), '1, 2');
  assert.equal(Quiz.parseLeadingNumber('1~3'), '1~3');
  assert.equal(Quiz.parseLeadingNumber('3 - 2'), '3 - 2');
  assert.equal(Quiz.parseLeadingNumber(''), '');
});
