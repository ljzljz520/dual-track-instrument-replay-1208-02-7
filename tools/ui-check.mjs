/*!
 * 真实浏览器验收（Playwright + Chromium，仅用于开发自检；npm test 不依赖它）。
 * 运行：LD_LIBRARY_PATH=/tmp/pwlibs/usr/lib/aarch64-linux-gnu:/tmp/pwlibs/lib/aarch64-linux-gnu \
 *       node tools/ui-check.mjs（或 npm run ui:check）
 * 可选：UI_BENCH_CYCLES=500 UI_PORT=8099
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 本容器内 Chromium 的系统依赖被解压在 /tmp/pwlibs（无 root 安装）；
// 若该目录存在则注入动态库搜索路径，保证 npm run ui:check 可直接运行。
const localLib = '/tmp/pwlibs/usr/lib/aarch64-linux-gnu:/tmp/pwlibs/lib/aarch64-linux-gnu';
if (existsSync('/tmp/pwlibs/usr/lib/aarch64-linux-gnu') && !process.env.LD_LIBRARY_PATH) {
  process.env.LD_LIBRARY_PATH = localLib;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CYCLES = Number(process.env.UI_BENCH_CYCLES || 500);
const PORT = Number(process.env.UI_PORT || 8099);
const SHOT_DIR = '/tmp/ui-check';
mkdirSync(SHOT_DIR, { recursive: true });

const failures = [];
function check(name, cond, detail = '') {
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
  if (!cond) failures.push(name + (detail ? ' — ' + detail : ''));
}

async function waitForInitial(page, label) {
  await page.waitForFunction(() => {
    const a = document.querySelector('.track-card[data-track="1"] .status-text');
    const b = document.querySelector('.track-card[data-track="2"] .status-text');
    return a && b && a.textContent === '无采样' && b.textContent === '等待续传';
  }, { timeout: 15000 });
  const texts = await page.evaluate(() => ({
    t1: document.querySelector('.track-card[data-track="1"] .status-text').textContent,
    t2: document.querySelector('.track-card[data-track="2"] .status-text').textContent,
    c1: document.querySelector('.track-card[data-track="1"] .stat-value').textContent,
    c2: document.querySelectorAll('.track-card[data-track="2"] .stat-value')[0].textContent,
    emptyVisible: !document.querySelector('.track-card[data-track="1"] .chart-empty').hidden,
    emptyText: document.querySelector('.track-card[data-track="1"] .chart-empty').textContent,
    rows1: document.querySelectorAll('.track-card[data-track="1"] .points-table tbody tr').length,
    rows2: document.querySelectorAll('.track-card[data-track="2"] .points-table tbody tr').length
  }));
  console.log('[' + label + '] 初始状态:', JSON.stringify(texts));
  check(label + ' 轨1 徽章=无采样', texts.t1 === '无采样', texts.t1);
  check(label + ' 轨2 徽章=等待续传', texts.t2 === '等待续传', texts.t2);
  check(label + ' 轨1 确认点数=0', texts.c1 === '0', texts.c1);
  check(label + ' 轨2 确认点数=10', texts.c2 === '10', texts.c2);
  check(label + ' 轨1 空曲线提示可见且文案为无采样', texts.emptyVisible && texts.emptyText === '无采样', texts.emptyText);
  check(label + ' 轨1 明细表 0 行', texts.rows1 === 0, String(texts.rows1));
  check(label + ' 轨2 明细表 10 行', texts.rows2 === 10, String(texts.rows2));
  return texts;
}

async function canvasDrawCheck(page, label) {
  const px = await page.evaluate(() => {
    const out = {};
    for (const id of [1, 2]) {
      const c = document.querySelector('.track-card[data-track="' + id + '"] canvas');
      const ctx = c.getContext('2d');
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let drawn = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 24) drawn++;
      out[id] = { w: c.width, h: c.height, drawn };
    }
    return out;
  });
  console.log('[' + label + '] 画布像素:', JSON.stringify(px));
  check(label + ' 轨2 画布有实质绘制（曲线/网格）', px[2].drawn > 300, 'drawn=' + px[2].drawn);
  check(label + ' 轨1 画布已初始化', px[1].w > 100 && px[1].h > 100, px[1].w + 'x' + px[1].h);
}

async function resumeAndVerify(page, label) {
  await page.click('#btn-resume');
  await page.waitForFunction(() => {
    const b = document.querySelector('.track-card[data-track="2"] .status-text');
    return b && b.textContent === '回放完成';
  }, { timeout: 20000 });
  const eq = await page.evaluate(() => {
    const App = window.DTRApp;
    const sc = App.example.buildScenario();
    const oneShot = App.core.parseAll(sc.full);
    const snap = App.getSnapshot();
    const t1 = snap.tracks.find((t) => t.id === 1);
    const t2 = snap.tracks.find((t) => t.id === 2);
    const exp = oneShot.tracks[1].points;
    const diffs = [];
    if (t2.points.length !== exp.length) diffs.push('length ' + t2.points.length + '!=' + exp.length);
    for (let i = 0; i < Math.min(t2.points.length, exp.length); i++) {
      const a = t2.points[i], b = exp[i];
      if (a.tUs !== b.tUs || !Object.is(a.v, b.v)) diffs.push('#' + i);
    }
    return {
      diffs,
      t1Text: t1.statusText, t1Count: t1.confirmedCount,
      t2Text: t2.statusText, t2Count: t2.confirmedCount,
      first: t2.points[0], last: t2.points[t2.points.length - 1]
    };
  });
  console.log('[' + label + '] 续传后:', JSON.stringify({ ...eq, diffs: eq.diffs.slice(0, 10) }));
  check(label + ' 续传后轨2=回放完成/24点', eq.t2Text === '回放完成' && eq.t2Count === 24, eq.t2Text + '/' + eq.t2Count);
  check(label + ' 轨1 仍为无采样/0点', eq.t1Text === '无采样' && eq.t1Count === 0);
  check(label + ' 续传各点与一次送达逐点相同（时刻+f64读数）', eq.diffs.length === 0, 'mismatch=' + eq.diffs.join(','));
  const rows = await page.locator('.track-card[data-track="2"] .points-table tbody tr').count();
  check(label + ' 轨2 明细表渲染全部 24 行', rows === 24, 'rows=' + rows);
}

async function verifyEquivalence(page, label) {
  const eq = await page.evaluate(() => {
    const App = window.DTRApp;
    const sc = App.example.buildScenario();
    const oneShot = App.core.parseAll(sc.full);
    const snap = App.getSnapshot();
    const t1 = snap.tracks.find((t) => t.id === 1);
    const t2 = snap.tracks.find((t) => t.id === 2);
    const exp = oneShot.tracks[1].points;
    const diffs = [];
    if (t2.points.length !== exp.length) diffs.push('length ' + t2.points.length + '!=' + exp.length);
    for (let i = 0; i < Math.min(t2.points.length, exp.length); i++) {
      const a = t2.points[i], b = exp[i];
      if (a.tUs !== b.tUs || !Object.is(a.v, b.v)) diffs.push('#' + i);
    }
    return {
      diffs,
      t1Text: t1.statusText, t1Count: t1.confirmedCount,
      t2Text: t2.statusText, t2Count: t2.confirmedCount
    };
  });
  console.log('[' + label + '] 续传后:', JSON.stringify(eq));
  check(label + ' 续传后轨2=回放完成/24点', eq.t2Text === '回放完成' && eq.t2Count === 24, eq.t2Text + '/' + eq.t2Count);
  check(label + ' 轨1 仍为无采样/0点', eq.t1Text === '无采样' && eq.t1Count === 0);
  check(label + ' 续传各点与一次送达逐点相同（时刻+f64读数）', eq.diffs.length === 0, 'mismatch=' + eq.diffs.join(','));
  const rows = await page.locator('.track-card[data-track="2"] .points-table tbody tr').count();
  check(label + ' 轨2 明细表渲染全部 24 行', rows === 24, 'rows=' + rows);
  return eq;
}

async function midPauseResumeFlow(page, label) {
  // 在真实页面里重新打开示例，小块续传至第 4 个块后请求暂停（模拟用户点“暂停”）
  const mid = await page.evaluate(async () => {
    const App = window.DTRApp;
    App.openExample();
    const session = App.getSession();
    const sc = App.example.buildScenario();
    let n = 0;
    const p = session.resume(sc.suffix, {
      chunkSize: 16,
      yield: async () => { n += 1; if (n === 4) session.requestPause(); }
    });
    const snap = await p;
    return { phase: snap.phase, count: snap.tracks[1].confirmedCount, status: snap.tracks[1].statusText };
  });
  console.log('[' + label + '] 中途暂停点:', JSON.stringify(mid));
  check(label + ' 续传中途可暂停（paused，点数介于10~24）',
    mid.phase === 'paused' && mid.count > 10 && mid.count < 24, JSON.stringify(mid));
  await page.waitForSelector('#btn-resume:not([disabled])', { timeout: 5000 });
  // 走真实按钮路径：UI 用同一个 suffix 引用再次调用 resume，必须从断点继续
  await page.click('#btn-resume');
  await page.waitForFunction(() => {
    const b = document.querySelector('.track-card[data-track="2"] .status-text');
    return b && b.textContent === '回放完成';
  }, { timeout: 20000 });
  await verifyEquivalence(page, label + '-断点续传');
}

async function runBenchmark(page, label) {
  const heapBefore = await page.evaluate(() => {
    if (window.gc) window.gc();
    return performance.memory ? performance.memory.usedJSHeapSize : 0;
  });
  const result = await page.evaluate(async (cycles) => {
    return await window.DTRApp.runBenchmark({ cycles, targetBytes: 65536 });
  }, CYCLES);
  const heapAfter = await page.evaluate(() => {
    if (window.gc) window.gc();
    return performance.memory ? performance.memory.usedJSHeapSize : 0;
  });
  const report = {
    label,
    cycles: result.cycles,
    targetBytes: result.targetBytes,
    visible: result.visible,
    commit: result.commit,
    cycleWallP95: result.cycleWall.p95,
    passP95Under65: result.visible.p95 < 65,
    jsHeapBefore: heapBefore,
    jsHeapAfterGc: heapAfter,
    jsHeapGrowthMiB: (heapAfter - heapBefore) / 1048576
  };
  console.log('[' + label + '] 浏览器基准 P50=' + result.visible.p50.toFixed(3)
    + ' P95=' + result.visible.p95.toFixed(3) + ' P99=' + result.visible.p99.toFixed(3)
    + ' Max=' + result.visible.max.toFixed(3) + ' ms');
  console.log('[' + label + '] 提交 P95=' + result.commit.p95.toFixed(3)
    + ' ms；JS 堆 GC 后增长 ' + report.jsHeapGrowthMiB.toFixed(2) + ' MiB');
  check(label + ' 真实浏览器 500×64KiB 结束→可见 P95 < 65ms', result.visible.p95 < 65,
    'P95=' + result.visible.p95.toFixed(3) + 'ms');
  check(label + ' 基准结果对象含 500 轮', result.cycles === 500);
  return report;
}

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' }, stdio: 'ignore'
  });
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch('http://127.0.0.1:' + PORT + '/'); if (r.ok) break; } catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    const manifest = await (await fetch('http://127.0.0.1:' + PORT + '/examples/example-manifest.json')).json();
    check('HTTP 静态服务与示例清单可访问', manifest.format === 'DTRTAPE1' && manifest.expected.track2.sampleCount === 24);

    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--js-flags=--expose-gc']
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });

    // ---- A. file:// 直开（无服务器也可用）----
    const pageFile = await context.newPage();
    const fileErrors = [];
    pageFile.on('pageerror', (e) => fileErrors.push(String(e)));
    await pageFile.goto('file://' + path.join(ROOT, 'index.html'), { waitUntil: 'load' });
    await waitForInitial(pageFile, 'file://');
    await canvasDrawCheck(pageFile, 'file://');
    await pageFile.screenshot({ path: path.join(SHOT_DIR, '01-file-initial-paused.png'), fullPage: true });
    await midPauseResumeFlow(pageFile, 'file://');
    await pageFile.screenshot({ path: path.join(SHOT_DIR, '02-file-resumed.png'), fullPage: true });
    check('file:// 路径无页面脚本错误', fileErrors.length === 0, fileErrors.join(' | ').slice(0, 300));

    // 关窗 → 回到空闲 → 再点“打开示例试带”恢复规定状态
    await pageFile.click('#btn-close');
    const closedPhase = await pageFile.evaluate(() => window.DTRApp.getSnapshot().phase);
    check('关闭窗口后会话 phase=idle', closedPhase === 'idle', closedPhase);
    await pageFile.click('#btn-open-example');
    await waitForInitial(pageFile, 'reopen');
    await pageFile.close();

    // ---- B. http:// 路径功能复核 + 真实浏览器性能基准 ----
    const pageHttp = await context.newPage();
    const httpErrors = [];
    pageHttp.on('pageerror', (e) => httpErrors.push(String(e)));
    await pageHttp.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'load' });
    await waitForInitial(pageHttp, 'http');
    await resumeAndVerify(pageHttp, 'http');
    await pageHttp.screenshot({ path: path.join(SHOT_DIR, '03-http-resumed.png'), fullPage: true });
    const benchReport = await runBenchmark(pageHttp, 'http-browser');
    await pageHttp.screenshot({ path: path.join(SHOT_DIR, '04-after-bench.png'), fullPage: true });
    check('http:// 路径无页面脚本错误', httpErrors.length === 0, httpErrors.join(' | ').slice(0, 300));

    const allReports = [benchReport];
    writeFileSync(path.join(ROOT, 'bench-results.json'), JSON.stringify({
      timestamp: new Date().toISOString(),
      environment: { platform: process.platform, arch: process.arch, node: process.version },
      reports: allReports,
      checks: failures
    }, null, 2));
    writeFileSync(path.join(SHOT_DIR, 'bench-results.json'), JSON.stringify(allReports, null, 2));

    await browser.close();
    console.log('\n截图与结果已写入 ' + SHOT_DIR + ' 与 /workspace/bench-results.json');
  } finally {
    server.kill('SIGTERM');
  }

  if (failures.length) {
    console.error('\nUI CHECK FAILED: ' + failures.length + ' 项');
    for (const f of failures) console.error(' - ' + f);
    process.exit(1);
  }
  console.log('\n=== UI CHECK ALL PASS ===');
}

main().catch((e) => { console.error(e); process.exit(1); });
