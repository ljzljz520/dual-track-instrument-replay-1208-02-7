/*!
 * 浏览器进程树 RSS 探针（开发自检，不属于 npm test）。
 * 测量规格内存条款在真实 Chromium 进程树层面的表现：
 *   ?autostart=0 干净页 → 打开示例（轨2停在样点字节中间）→ 关闭窗口
 * 采样 /proc 下所有可执行文件位于 ms-playwright 目录的进程 VmRSS 之和。
 * 运行：node tools/mem-browser.mjs（或 npm run mem:browser）
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const localLib = '/tmp/pwlibs/usr/lib/aarch64-linux-gnu:/tmp/pwlibs/lib/aarch64-linux-gnu';
if (existsSync('/tmp/pwlibs/usr/lib/aarch64-linux-gnu') && !process.env.LD_LIBRARY_PATH) {
  process.env.LD_LIBRARY_PATH = localLib;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.MEM_PORT || 8102);
const LIMIT_MIB = 12;

function browserTreeRssMiB() {
  let totalKb = 0;
  const pids = readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  for (const pid of pids) {
    try {
      const exe = readlinkSync('/proc/' + pid + '/exe');
      if (!exe.includes('ms-playwright')) continue;
      const status = readFileSync('/proc/' + pid + '/status', 'utf8');
      const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
      if (m) totalKb += Number(m[1]);
    } catch { /* 进程已退出或无权读取 */ }
  }
  return totalKb / 1024;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' }, stdio: 'ignore'
  });
  let failures = 0;
  const check = (name, cond, detail) => {
    console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''));
    if (!cond) failures++;
  };

  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch('http://127.0.0.1:' + PORT + '/'); if (r.ok) break; } catch { await sleep(200); }
    }

    const browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--js-flags=--expose-gc']
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto('http://127.0.0.1:' + PORT + '/?autostart=0', { waitUntil: 'load' });
    await page.waitForFunction(() => !!window.DTRApp);
    await sleep(1200); // 让浏览器/渲染进程完成初始化

    // 预热一轮完整开/关：首次绘制会支付 Canvas  backing、CJK 字体映射、
    // 惰性 JIT 编译等一次性成本；规格内存条款衡量的是“打开→关窗”动作本身的常驻增量。
    await page.click('#btn-open-example');
    await page.waitForFunction(() => {
      const b = document.querySelector('.track-card[data-track="2"] .status-text');
      return b && b.textContent === '等待续传';
    }, { timeout: 15000 });
    await sleep(400);
    await page.click('#btn-close');
    await page.waitForFunction(() => window.DTRApp.getSnapshot().phase === 'idle', { timeout: 5000 });
    await sleep(1000);
    await page.evaluate(() => { if (window.gc) window.gc(); });
    await sleep(500);

    const rssBefore = browserTreeRssMiB();
    console.log('浏览器进程树 RSS（预热后、测量轮打开前）= ' + rssBefore.toFixed(1) + ' MiB');

    await page.click('#btn-open-example');
    await page.waitForFunction(() => {
      const a = document.querySelector('.track-card[data-track="1"] .status-text');
      const b = document.querySelector('.track-card[data-track="2"] .status-text');
      return a && b && a.textContent === '无采样' && b.textContent === '等待续传';
    }, { timeout: 15000 });
    await sleep(500);
    const state = await page.evaluate(() => ({
      t1: document.querySelector('.track-card[data-track="1"] .status-text').textContent,
      t2: document.querySelector('.track-card[data-track="2"] .status-text').textContent,
      n2: document.querySelectorAll('.track-card[data-track="2"] .stat-value')[0].textContent
    }));
    const rssOpen = browserTreeRssMiB();
    console.log('暂停态已呈现 ' + JSON.stringify(state) + '；RSS（暂停打开后）= ' + rssOpen.toFixed(1) + ' MiB');

    await page.click('#btn-close');
    await page.waitForFunction(() => window.DTRApp.getSnapshot().phase === 'idle', { timeout: 5000 });
    await sleep(800);
    await page.evaluate(() => { if (window.gc) window.gc(); });
    await sleep(500);
    const rssClose = browserTreeRssMiB();
    const deltaSingle = rssClose - rssBefore;
    console.log('RSS（关窗后）= ' + rssClose.toFixed(1) + ' MiB；本轮增量 = ' + (deltaSingle >= 0 ? '+' : '') + deltaSingle.toFixed(2) + ' MiB');
    check('真实浏览器 暂停关窗后进程树 RSS 较打开前增量 ≤ 12 MiB', deltaSingle <= LIMIT_MIB,
      'before=' + rssBefore.toFixed(1) + ' open=' + rssOpen.toFixed(1) + ' close=' + rssClose.toFixed(1) + ' Δ=' + deltaSingle.toFixed(2) + 'MiB');
    check('关窗后页面 phase=idle 且无脚本错误',
      (await page.evaluate(() => window.DTRApp.getSnapshot().phase)) === 'idle' && errors.length === 0,
      errors.join(' | ').slice(0, 200));

    // 加强：真实 UI 会话层面 500 次“打开示例(暂停)→关窗”循环。
    // 应用层泄漏以 GC 后 JS 堆增量为准（整浏览器进程树 RSS 含分配器保留/字体缓存噪声，仅记录）。
    const rssLoopBefore = browserTreeRssMiB();
    const heapLoopBefore = await page.evaluate(() => {
      if (window.gc) window.gc();
      return performance.memory ? performance.memory.usedJSHeapSize : 0;
    });
    await page.evaluate(async () => {
      const App = window.DTRApp;
      for (let i = 0; i < 500; i++) {
        App.openExample();
        App.getSession().close(); // 与点“关闭窗口”等价的控制器销毁路径（持久卡片由 App 持有）
        if (i % 100 === 99 && window.gc) window.gc();
      }
      if (window.gc) window.gc();
    });
    await sleep(800);
    const heapLoopAfter = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : 0));
    const rssLoopAfter = browserTreeRssMiB();
    const loopRssGrowth = rssLoopAfter - rssLoopBefore;
    const loopHeapGrowthMiB = (heapLoopAfter - heapLoopBefore) / 1048576;
    console.log('500 次暂停开/关循环：浏览器进程树 RSS 增长 = ' + loopRssGrowth.toFixed(2)
      + ' MiB（记录）；页面 JS 堆 GC 后增长 = ' + loopHeapGrowthMiB.toFixed(3) + ' MiB');
    check('真实浏览器 500 次暂停开/关循环 JS 堆增长 ≤ 12 MiB（无应用层泄漏）', loopHeapGrowthMiB <= LIMIT_MIB,
      'heapΔ=' + loopHeapGrowthMiB.toFixed(3) + 'MiB；treeRssΔ=' + loopRssGrowth.toFixed(2) + 'MiB');

    await browser.close();
  } finally {
    server.kill('SIGTERM');
  }

  if (failures) {
    console.error('\nMEM-BROWSER FAILED: ' + failures + ' 项');
    process.exit(1);
  }
  console.log('\n=== MEM-BROWSER PASS ===');
}

main().catch((e) => { console.error(e); process.exit(1); });
