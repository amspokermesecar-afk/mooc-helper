#!/usr/bin/env node
/**
 * MOOC 学习助手统一测试运行器（零外部依赖）
 *
 * 用法：
 *   node scripts/run-tests.mjs               # 完整运行：语法 + 清单校验 + Node 单测 + Headless Chrome 浏览器夹具
 *   node scripts/run-tests.mjs --syntax-only # 仅跑 JS 语法检查与 manifest.json 校验
 *   node scripts/run-tests.mjs --unit-only   # 仅跑 Node 单元测试
 *   node scripts/run-tests.mjs --browser-only# 仅跑浏览器 HTML 回归夹具
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const syntaxOnly = args.has('--syntax-only');
const unitOnly = args.has('--unit-only');
const browserOnly = args.has('--browser-only');
const runAll = !syntaxOnly && !unitOnly && !browserOnly;

const RUNTIME_JS_FILES = [
  'shared/config.js',
  'background.js',
  'content/probe-core.js',
  'content/panel-ui.js',
  'content/quiz-engine.js',
  'content/content.js',
  'popup/popup.js',
  'options/options.js',
  'scripts/run-tests.mjs'
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const BROWSER_SUITES = [
  { name: 'mock.html', path: '/test/mock.html', budget: 5000 },
  { name: 'frames.html', path: '/test/frames.html', budget: 20000 },

  // slides.html (7 modes)
  { name: 'slides (default)', path: '/test/slides.html', budget: 15000 },
  { name: 'slides (manual)', path: '/test/slides.html?mode=manual', budget: 12000 },
  { name: 'slides (stuck)', path: '/test/slides.html?mode=stuck', budget: 20000 },
  { name: 'slides (pointer)', path: '/test/slides.html?mode=pointer', budget: 15000 },
  { name: 'slides (surroundings)', path: '/test/slides.html?mode=surroundings', budget: 15000 },
  { name: 'slides (img-svg)', path: '/test/slides.html?mode=img-svg', budget: 15000 },
  { name: 'slides (multi-jump)', path: '/test/slides.html?mode=multi-jump', budget: 15000 },

  // harness.html (25 modes + 1 unknown-mode guard)
  { name: 'harness (default)', path: '/test/harness.html', budget: 24000 },
  { name: 'harness (partial)', path: '/test/harness.html?mode=partial', budget: 24000 },
  { name: 'harness (discuss)', path: '/test/harness.html?mode=discuss', budget: 24000 },
  { name: 'harness (stuck)', path: '/test/harness.html?mode=stuck', budget: 24000 },
  { name: 'harness (image)', path: '/test/harness.html?mode=image', budget: 24000 },
  { name: 'harness (essay)', path: '/test/harness.html?mode=essay', budget: 24000 },
  { name: 'harness (essay-math)', path: '/test/harness.html?mode=essay-math', budget: 24000 },
  { name: 'harness (echo)', path: '/test/harness.html?mode=echo', budget: 24000 },
  { name: 'harness (refuse)', path: '/test/harness.html?mode=refuse', budget: 24000 },
  { name: 'harness (manual-submit)', path: '/test/harness.html?mode=manual-submit', budget: 24000 },
  { name: 'harness (draft)', path: '/test/harness.html?mode=draft', budget: 24000 },
  { name: 'harness (bad-stem)', path: '/test/harness.html?mode=bad-stem', budget: 24000 },
  { name: 'harness (stale-toast)', path: '/test/harness.html?mode=stale-toast', budget: 24000 },
  { name: 'harness (blocked-video)', path: '/test/harness.html?mode=blocked-video', budget: 15000 },
  { name: 'harness (attachment)', path: '/test/harness.html?mode=attachment', budget: 15000 },
  { name: 'harness (url-catalog)', path: '/test/harness.html?mode=url-catalog', budget: 20000 },
  { name: 'harness (video-quiz)', path: '/test/harness.html?mode=video-quiz', budget: 24000 },
  { name: 'harness (stop-answer)', path: '/test/harness.html?mode=stop-answer', budget: 15000 },
  { name: 'harness (stop-confirm)', path: '/test/harness.html?mode=stop-confirm', budget: 15000 },
  { name: 'harness (submit-retry)', path: '/test/harness.html?mode=submit-retry', budget: 24000 },
  { name: 'harness (spa-video-reuse)', path: '/test/harness.html?mode=spa-video-reuse', budget: 24000 },
  { name: 'harness (fatal-auth)', path: '/test/harness.html?mode=fatal-auth', budget: 15000 },
  { name: 'harness (multi-partial)', path: '/test/harness.html?mode=multi-partial', budget: 24000 },
  { name: 'harness (dropdown-nav)', path: '/test/harness.html?mode=dropdown-nav', budget: 24000 },
  { name: 'harness (modal-unmount)', path: '/test/harness.html?mode=modal-unmount', budget: 20000 },
  { name: 'harness (unknown-mode guard)', path: '/test/harness.html?mode=__unknown__', budget: 5000, expectFail: 1 }
];

// ============================================================================
// Stage 1: JS 语法与 manifest.json 校验
// ============================================================================

async function runSyntaxAndManifestChecks() {
  console.log('\n=== [1/3] 语法检查与 manifest.json 校验 ===');
  let passed = 0;
  let failed = 0;
  const errors = [];

  for (const rel of RUNTIME_JS_FILES) {
    const full = path.join(ROOT_DIR, rel);
    try {
      await execFileAsync(process.execPath, ['--check', full]);
      passed++;
    } catch (err) {
      failed++;
      errors.push(`语法错误 ${rel}: ${err.stderr || err.message}`);
    }
  }

  // 校验 manifest.json 与所有引用资源存在性
  try {
    const manifestPath = path.join(ROOT_DIR, 'manifest.json');
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    if (manifest.manifest_version !== 3) {
      throw new Error(`manifest_version 应为 3，实际为 ${manifest.manifest_version}`);
    }
    if (Array.isArray(manifest.permissions) && manifest.permissions.includes('tabs')) {
      throw new Error('manifest.json 不应声明已移除的 "tabs" 权限');
    }

    const referenced = new Set();
    for (const val of Object.values(manifest.icons || {})) referenced.add(val);
    for (const val of Object.values(manifest.action?.default_icon || {})) referenced.add(val);
    if (manifest.action?.default_popup) referenced.add(manifest.action.default_popup);
    if (manifest.options_page) referenced.add(manifest.options_page);
    if (manifest.background?.service_worker) referenced.add(manifest.background.service_worker);
    for (const cs of manifest.content_scripts || []) {
      for (const js of cs.js || []) referenced.add(js);
      for (const css of cs.css || []) referenced.add(css);
    }

    for (const rel of referenced) {
      if (!fs.existsSync(path.join(ROOT_DIR, rel))) {
        throw new Error(`manifest.json 引用的文件不存在：${rel}`);
      }
    }

    // 验证关键默认开关未被回归修改
    const require = createRequire(import.meta.url);
    const Config = require(path.join(ROOT_DIR, 'shared/config.js'));
    if (Config.DEFAULTS.autoSubmit !== true || Config.DEFAULTS.autoPublishDiscussion !== true) {
      throw new Error('DEFAULTS.autoSubmit / autoPublishDiscussion 必须保持为 true');
    }
    passed++;
  } catch (err) {
    failed++;
    errors.push(`manifest/config 校验失败: ${err.message}`);
  }

  console.log(`语法与清单校验：${passed} 通过，${failed} 失败`);
  for (const e of errors) console.error('  ✘', e);
  return { passed, failed };
}

// ============================================================================
// Stage 2: Node 单元测试
// ============================================================================

async function runUnitTests() {
  console.log('\n=== [2/3] Node 单元测试 ===');
  const testDir = path.join(ROOT_DIR, 'test');
  const files = (await fsp.readdir(testDir))
    .filter((f) => f.endsWith('.test.cjs'))
    .sort()
    .map((f) => path.join(testDir, f));

  if (!files.length) {
    console.error('  ✘ 未找到任何 test/*.test.cjs 文件');
    return { passed: 0, failed: 1 };
  }

  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', ...files], {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      output += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      output += text;
      process.stderr.write(text);
    });
    child.on('close', (code) => {
      const passMatch = output.match(/ℹ pass (\d+)/);
      const failMatch = output.match(/ℹ fail (\d+)/);
      const passed = passMatch ? Number(passMatch[1]) : 0;
      const failed = failMatch ? Number(failMatch[1]) : code === 0 ? 0 : 1;
      resolve({ passed, failed: code === 0 ? failed : Math.max(1, failed) });
    });
  });
}

// ============================================================================
// Stage 3: Headless Chrome/Edge 浏览器 HTML 夹具
// ============================================================================

async function findBrowserBinary() {
  const envBin = process.env.CHROME_PATH;
  if (envBin && fs.existsSync(envBin)) return envBin;

  const candidates = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(localApp, 'Google\\Chrome\\Application\\chrome.exe'),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      path.join(localApp, 'Microsoft\\Edge\\Application\\msedge.exe')
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge'
    );
  }

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }

  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome', 'msedge']) {
    try {
      const { stdout } = await execFileAsync(lookupCmd, [name]);
      const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    } catch (_) {
      /* continue */
    }
  }
  return null;
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const decoded = decodeURIComponent(reqUrl.pathname);
        const rel = decoded.replace(/^\/+/, '');
        const full = path.resolve(ROOT_DIR, rel);
        if (!full.startsWith(ROOT_DIR + path.sep) && full !== ROOT_DIR) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        const stat = await fsp.stat(full).catch(() => null);
        if (!stat || !stat.isFile()) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const ext = path.extname(full).toLowerCase();
        const data = await fsp.readFile(full);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        res.end(data);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function runSingleBrowserSuite(browserBin, baseUrl, suite) {
  const startedAt = Date.now();
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mooc-test-'));
  const targetUrl = `${baseUrl}${suite.path}`;
  const cliArgs = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--mute-audio',
    '--window-size=1200,900',
    `--user-data-dir=${profileDir}`,
    `--virtual-time-budget=${suite.budget || 24000}`,
    '--dump-dom',
    targetUrl
  ];

  try {
    const { stdout } = await execFileAsync(browserBin, cliArgs, {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 35000
    });

    const durationMs = Date.now() - startedAt;
    const preMatch = stdout.match(/<pre\b([^>]*\bid="(?:out|result)"[^>]*)>([\s\S]*?)<\/pre>/i);
    if (!preMatch) {
      return {
        name: suite.name,
        ok: false,
        passed: 0,
        failed: 1,
        durationMs,
        details: ['未找到输出容器 #out / #result']
      };
    }

    const attrs = preMatch[1];
    const bodyText = decodeHtmlEntities(preMatch[2]);
    const done = /data-done="1"/i.test(attrs);
    const failAttr = attrs.match(/data-fail="(\d+)"/i);
    const passAttr = attrs.match(/data-pass="(\d+)"/i);
    const summaryMatch = bodyText.match(/合计：(\d+)\s*通过，(\d+)\s*失败/);

    const rawPass = passAttr ? Number(passAttr[1]) : summaryMatch ? Number(summaryMatch[1]) : 0;
    const rawFail = failAttr ? Number(failAttr[1]) : summaryMatch ? Number(summaryMatch[2]) : 1;

    if (suite.expectFail != null) {
      const ok = done && rawFail === suite.expectFail;
      return {
        name: suite.name,
        ok,
        passed: ok ? 1 : 0,
        failed: ok ? 0 : 1,
        durationMs,
        details: ok ? [] : [`期望 data-done="1" 且 data-fail="${suite.expectFail}"，实际 done=${done} fail=${rawFail}`]
      };
    }

    const ok = done && rawFail === 0 && rawPass > 0;
    const failedLines = bodyText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith('✘'));

    if (!done) {
      failedLines.unshift('夹具未完成（缺少 data-done="1"）');
    } else if (rawPass === 0 && rawFail === 0) {
      failedLines.unshift('未产出任何断言');
    }

    return {
      name: suite.name,
      ok,
      passed: rawPass,
      failed: ok ? 0 : Math.max(1, rawFail),
      durationMs,
      details: failedLines
    };
  } catch (err) {
    return {
      name: suite.name,
      ok: false,
      passed: 0,
      failed: 1,
      durationMs: Date.now() - startedAt,
      details: [`浏览器执行异常：${err.message}`]
    };
  } finally {
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runBrowserTests() {
  console.log('\n=== [3/3] 浏览器 HTML 夹具测试（Headless Chrome） ===');
  const browserBin = await findBrowserBinary();
  if (!browserBin) {
    console.error('  ✘ 未找到 Chrome 或 Edge，请设置 CHROME_PATH 环境变量。');
    return { suitesPassed: 0, suitesFailed: 1, assertionsPassed: 0, assertionsFailed: 1 };
  }
  console.log(`浏览器：${browserBin}`);

  const { server, port } = await startStaticServer();
  const baseUrl = `http://127.0.0.1:${port}`;
  const concurrency = Math.min(6, Math.max(2, os.cpus().length));
  const results = new Array(BROWSER_SUITES.length);
  let nextIdx = 0;

  try {
    const worker = async () => {
      while (nextIdx < BROWSER_SUITES.length) {
        const idx = nextIdx++;
        results[idx] = await runSingleBrowserSuite(browserBin, baseUrl, BROWSER_SUITES[idx]);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  let suitesPassed = 0;
  let suitesFailed = 0;
  let assertionsPassed = 0;
  let assertionsFailed = 0;

  const padName = Math.max(...results.map((r) => r.name.length)) + 2;
  for (const r of results) {
    assertionsPassed += r.passed;
    assertionsFailed += r.failed;
    if (r.ok) {
      suitesPassed++;
      console.log(
        `  ✔ ${r.name.padEnd(padName)} ${String(r.passed).padStart(2)} 通过,  0 失败  (${r.durationMs}ms)`
      );
    } else {
      suitesFailed++;
      console.log(
        `  ✘ ${r.name.padEnd(padName)} ${String(r.passed).padStart(2)} 通过, ${String(r.failed).padStart(2)} 失败  (${r.durationMs}ms)`
      );
      for (const line of r.details) {
        console.error(`      ${line}`);
      }
    }
  }

  console.log(
    `\n浏览器夹具合计：${suitesPassed}/${results.length} 套件通过，${assertionsPassed} 断言通过，${assertionsFailed} 断言失败`
  );
  return { suitesPassed, suitesFailed, assertionsPassed, assertionsFailed };
}

// ============================================================================
// 主入口
// ============================================================================

async function main() {
  const startedAt = Date.now();
  let totalFailed = 0;

  if (runAll || syntaxOnly) {
    const res = await runSyntaxAndManifestChecks();
    totalFailed += res.failed;
    if (res.failed > 0 && runAll) {
      console.error('\n语法或清单校验失败，提前中止。');
      process.exit(1);
    }
  }

  if (runAll || unitOnly) {
    const res = await runUnitTests();
    totalFailed += res.failed;
    if (res.failed > 0 && runAll) {
      console.error('\nNode 单元测试失败，提前中止。');
      process.exit(1);
    }
  }

  if (runAll || browserOnly) {
    const res = await runBrowserTests();
    totalFailed += res.suitesFailed + res.assertionsFailed;
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(2);
  console.log(`\n=== 总计耗时 ${elapsed}s · ${totalFailed === 0 ? '全部通过' : '存在失败'} ===`);
  process.exit(totalFailed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
