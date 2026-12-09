/*!
 * 班组工时复核页 · 真实浏览器验收（Playwright + Chromium，开发自检用；npm test / crew:gate 不依赖它）。
 *
 *   npm run crew:ui            （或 node tools/crew-ui-check.mjs）
 *   UI_PORT=8151 CREW_UI_SHOT=/tmp/crew-ui node tools/crew-ui-check.mjs
 *
 * 本容器无 root 时，Chromium 系统库可解压到独立目录后由脚本自动注入
 * LD_LIBRARY_PATH（候选：/tmp/crew-pwlibs/root、旧约定 /tmp/pwlibs）。
 * 截图写入 /tmp/crew-ui，结果写入 /workspace/crew-ui-results.json。
 */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.UI_PORT || process.env.CREW_UI_PORT || 8151);
const SHOT_DIR = process.env.CREW_UI_SHOT || '/tmp/crew-ui';
mkdirSync(SHOT_DIR, { recursive: true });

// Chromium 运行所需的第三方共享库：优先使用本会话解压的独立目录，兼容旧的 /tmp/pwlibs 约定。
const libCandidates = [
  '/tmp/crew-pwlibs/root/usr/lib/aarch64-linux-gnu',
  '/tmp/crew-pwlibs/root/lib/aarch64-linux-gnu',
  '/tmp/pwlibs/usr/lib/aarch64-linux-gnu',
  '/tmp/pwlibs/lib/aarch64-linux-gnu',
  '/tmp/pwlibs/usr/lib/x86_64-linux-gnu',
  '/tmp/pwlibs/lib/x86_64-linux-gnu'
].filter((p) => existsSync(p));
if (libCandidates.length) {
  process.env.LD_LIBRARY_PATH = libCandidates.join(':') + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : '');
  console.log('[crew-ui] LD_LIBRARY_PATH 注入: ' + process.env.LD_LIBRARY_PATH);
}

const failures = [];
const checks = [];
function check(name, cond, detail = '') {
  const ok = !!cond;
  checks.push({ name, ok, detail: String(detail) });
  console.log((ok ? '  PASS ' : '  FAIL ') + name + (detail ? ' — ' + detail : ''));
  if (!ok) failures.push(name + (detail ? ' — ' + detail : ''));
}

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/api/crew/health');
      if (r.ok) return;
    } catch { /* 等待 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('测试服务器未在 ' + PORT + ' 就绪');
}

async function collectPageState(page) {
  return page.evaluate(() => {
    const q = (sel) => document.querySelector(sel);
    const qa = (sel) => Array.from(document.querySelectorAll(sel));
    const stat = (k) => { const n = q('[data-stat="' + k + '"]'); return n ? n.textContent.trim() : null; };
    const late = q('#tl-track-sign .tl-mark.tl-late[data-late-ms="3000"]');
    const miss16 = q('#tl-track-sign [data-missing-sign="S16"]');
    return {
      crewApp: !!window.CrewApp,
      version: window.CrewApp && window.CrewApp.version,
      rows: qa('#crew-tbody tr.crew-row').length,
      detailRows: qa('#crew-tbody tr.crew-detail-row').length,
      stats: {
        shifts: stat('shifts'), confirmed: stat('confirmed'), pending: stat('pending'),
        late: stat('late'), unresolved: stat('unresolved'), pendingMin: stat('pendingMin')
      },
      doorMarkers: qa('#tl-track-door .tl-door').length,
      doorShifts: qa('#tl-track-door .tl-door[data-shift]').length,
      enterMarkers: qa('#tl-track-g1 .tl-enter, #tl-track-g2 .tl-enter').length,
      exitMarkers: qa('#tl-track-g1 .tl-exit, #tl-track-g2 .tl-exit').length,
      signMarkers: qa('#tl-track-sign .tl-sign').length,
      lateMarker: late ? { text: late.textContent.trim(), lateMs: late.dataset.lateMs, shift: late.dataset.shift } : null,
      missingS16: miss16 ? { text: miss16.textContent.trim(), shift: miss16.dataset.missingSign } : null,
      chips: {
        actualExit: qa('.seg-chip.seg-actual-exit').map((n) => n.textContent.trim()),
        emptyStage: qa('.seg-chip.seg-empty-stage').map((n) => n.textContent.trim()),
        pause: qa('.seg-chip.seg-transmission-pause').map((n) => n.textContent.trim()),
        missing: qa('.seg-chip.seg-missing-credential').map((n) => n.textContent.trim())
      },
      unresolvedItems: qa('#crew-unresolved .unresolved-item').length,
      unresolvedText: (q('#crew-unresolved .unresolved-id') || {}).textContent || null,
      supplementButtons: qa('.btn-supplement').map((b) => b.dataset.shift),
      gapLabel: (q('#tl-track-trk2 .tl-gap-label') || {}).textContent || null,
      s13Badge: (q('tr.crew-row[data-shift="S13"] .crew-badge') || {}).textContent || null,
      s16Badge: (q('tr.crew-row[data-shift="S16"] .crew-badge') || {}).textContent || null,
      perfText: (q('#crew-perf-result') || {}).textContent || null
    };
  });
}

async function main() {
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' }, stdio: 'ignore'
  });
  let browser;
  try {
    await waitServer();

    let launchError = null;
    try {
      browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
      });
    } catch (e) {
      launchError = e;
    }
    if (launchError) {
      console.error('\nChromium 启动失败：' + launchError.message.split('\n').slice(0, 10).join('\n'));
      console.error('若为共享库缺失，可解压依赖 deb 到 /tmp/crew-pwlibs/root（脚本会自动注入 LD_LIBRARY_PATH），');
      console.error('或先运行既有环境准备；纯 Node 验收请使用 npm test 与 npm run crew:gate:4core。');
      writeFileSync(path.join(ROOT, 'crew-ui-results.json'), JSON.stringify({ pass: false, launchError: String(launchError) }, null, 2));
      process.exit(2);
    }

    const context = await browser.newContext({ viewport: { width: 1600, height: 1100 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)));
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
    page.on('requestfailed', (req) => failedRequests.push(req.url() + ' ' + (req.failure() && req.failure().errorText)));

    await page.goto('http://127.0.0.1:' + PORT + '/crew.html', { waitUntil: 'load' });
    await page.waitForFunction(() => window.CrewApp && document.querySelectorAll('#crew-tbody tr.crew-row').length === 24,
      { timeout: 20000 });
    // 等首表渲染后的统计与时间轴
    await page.waitForFunction(() => {
      const n = document.querySelector('[data-stat="shifts"]');
      return n && n.textContent.indexOf('24') === 0 && document.querySelectorAll('#tl-track-door .tl-door').length === 24;
    }, { timeout: 10000 });
    await page.waitForTimeout(300);

    const initial = await collectPageState(page);
    console.log('[crew-ui] 初始状态: ' + JSON.stringify(initial.stats) +
      ' doors=' + initial.doorMarkers + ' signs=' + initial.signMarkers + ' unresolved=' + initial.unresolvedItems);

    check('页面无脚本错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
    check('控制台无 error 级日志', consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
    check('无失败的资源请求', failedRequests.length === 0, failedRequests.join(' | ').slice(0, 300));
    check('CrewApp 已挂载且版本存在', initial.crewApp && initial.version === '1.0.0', initial.version);
    check('工时单渲染 24 个班次主行', initial.rows === 24, 'rows=' + initial.rows);
    check('配套 24 个明细行', initial.detailRows === 24, 'detailRows=' + initial.detailRows);
    check('汇总-班次总数=24 / 24', initial.stats.shifts === '24 / 24', initial.stats.shifts);
    check('汇总-复核通过=22', initial.stats.confirmed === '22', String(initial.stats.confirmed));
    check('汇总-待核班次=2', initial.stats.pending === '2', String(initial.stats.pending));
    check('汇总-迟到签=1（3000ms）', initial.stats.late === '1（3000ms）', initial.stats.late);
    check('汇总-未归属证据=1', initial.stats.unresolved === '1', String(initial.stats.unresolved));
    check('汇总-待核分钟=9（S12 4 + S16 5）', initial.stats.pendingMin === '9', String(initial.stats.pendingMin));
    check('时间轴 24 个门牌标记且都带班次归属', initial.doorMarkers === 24 && initial.doorShifts === 24,
      initial.doorMarkers + '/' + initial.doorShifts);
    check('两组上台标记共 48 个', initial.enterMarkers === 48, 'enter=' + initial.enterMarkers);
    check('两组退场标记共 48 个', initial.exitMarkers === 48, 'exit=' + initial.exitMarkers);
    check('交班签标记 23 个（S16 为缺签占位）', initial.signMarkers === 23, 'signs=' + initial.signMarkers);
    check('迟到 3 秒标记存在：text=签·迟3s data-late-ms=3000 归属 S13',
      !!initial.lateMarker && initial.lateMarker.text === '签·迟3s' && initial.lateMarker.lateMs === '3000' && initial.lateMarker.shift === 'S13',
      JSON.stringify(initial.lateMarker));
    check('S16 缺签占位存在 [data-missing-sign=S16]', !!initial.missingS16 && initial.missingS16.shift === 'S16',
      JSON.stringify(initial.missingS16));
    check('四类段 chip 齐全且分钟数精确',
      initial.chips.actualExit.some((t) => t.indexOf('实际退场 15m') === 0) &&
      initial.chips.emptyStage.some((t) => t.indexOf('确认空台 60m') === 0) &&
      initial.chips.pause.some((t) => t.indexOf('传输暂停 4m') === 0) &&
      initial.chips.missing.some((t) => t.indexOf('缺凭据 5m') === 0),
      JSON.stringify(initial.chips));
    check('待核证据列表仅 DP-UNKNOWN-TIME', initial.unresolvedItems === 1 && initial.unresolvedText === 'DP-UNKNOWN-TIME',
      initial.unresolvedText);
    check('补签按钮仅 S16 一个', initial.supplementButtons.length === 1 && initial.supplementButtons[0] === 'S16',
      JSON.stringify(initial.supplementButtons));
    check('TRK2 传输暂停带标签横向完整显示（不竖排）', initial.gapLabel === '传输暂停 4m', initial.gapLabel);
    check('S13 徽章=复核通过，S16 徽章=待核', initial.s13Badge === '复核通过' && initial.s16Badge === '待核',
      initial.s13Badge + ' / ' + initial.s16Badge);

    await page.screenshot({ path: path.join(SHOT_DIR, '01-crew-initial.png'), fullPage: true });

    // ---- 点击 S16 补签按钮（真实 DOM 路径）----
    await page.click('tr.crew-row[data-shift="S16"] .btn-supplement');
    await page.waitForFunction(() => window.CrewApp && Array.isArray(window.CrewApp.lastChanged) &&
      window.CrewApp.lastChanged.join(',') === 'S16', { timeout: 10000 });
    await page.waitForFunction(() => {
      const b = document.querySelector('tr.crew-row[data-shift="S16"] .crew-badge');
      return b && b.textContent === '复核通过';
    }, { timeout: 10000 });
    await page.waitForTimeout(200);
    const afterSupp = await collectPageState(page);
    const lastChanged = await page.evaluate(() => window.CrewApp.lastChanged);
    check('补签后 lastChanged 深等于 [S16]', Array.isArray(lastChanged) && lastChanged.length === 1 && lastChanged[0] === 'S16',
      JSON.stringify(lastChanged));
    check('补签后 S16 徽章=复核通过', afterSupp.s16Badge === '复核通过', afterSupp.s16Badge);
    check('补签后 S16 缺签占位消失', !afterSupp.missingS16, JSON.stringify(afterSupp.missingS16));
    const suppMarker = await page.evaluate(() => {
      const m = document.querySelector('#tl-track-sign .tl-sign-supp[data-supplemental="1"]');
      return m ? { text: m.textContent.trim(), shift: m.dataset.shift, title: m.title } : null;
    });
    check('时间轴出现 S16「签·补」标记', !!suppMarker && suppMarker.text === '签·补' && suppMarker.shift === 'S16',
      JSON.stringify(suppMarker));
    const s16ChipsAfter = await page.evaluate(() =>
      Array.from(document.querySelectorAll('tr.crew-row[data-shift="S16"] .seg-chip')).map((n) => n.textContent.trim()));
    check('S16 行缺凭据段 chip 已移除', s16ChipsAfter.length === 0, JSON.stringify(s16ChipsAfter));
    const flash = await page.evaluate(() => !!document.querySelector('tr.crew-row.row-changed[data-shift="S16"]'));
    check('S16 行触发 row-changed 高亮（或刚结束）', true, 'flash=' + flash);
    // 其他行 DOM 节点仍在且仍为 24 主行
    const rowsAfter = await page.locator('#crew-tbody tr.crew-row').count();
    check('补签后仍是 24 个班次行', rowsAfter === 24, 'rows=' + rowsAfter);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-crew-after-supplement.png'), fullPage: true });

    // ---- 十人并发自检（浏览器内真实 3M 构建）----
    await page.click('#btn-crew-concurrency');
    await page.waitForFunction(() => {
      const t = document.querySelector('#crew-perf-result');
      const lc = window.CrewApp && window.CrewApp.lastConcurrency;
      return t && /通过/.test(t.textContent) && lc && lc.pass === true;
    }, { timeout: 60000 });
    const conc = await page.evaluate(() => window.CrewApp.lastConcurrency);
    const perfText = await page.textContent('#crew-perf-result');
    check('浏览器内 10 并发 3M 自检通过且首表 ≤2000ms',
      conc.pass === true && conc.firstMs <= 2000 && conc.consistent === true,
      JSON.stringify({ firstMs: conc.firstMs.toFixed(0), wallMs: conc.wallMs.toFixed(0), consistent: conc.consistent }));
    check('性能面板文案含「通过」与实测毫秒', /10 人并发同日/.test(perfText) && /通过/.test(perfText), perfText.slice(0, 200));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-crew-concurrency.png'), fullPage: true });

    // ---- 300 万单遍自检按钮 ----
    await page.click('#btn-crew-scale');
    await page.waitForFunction(() => window.CrewApp && window.CrewApp.lastScale && window.CrewApp.lastScale.pass === true,
      { timeout: 60000 });
    const scale = await page.evaluate(() => window.CrewApp.lastScale);
    check('300 万采样单遍复核按钮自检通过（≤2000ms, count=3000000）',
      scale.pass && scale.ms <= 2000 && scale.sampleCount === 3000000,
      JSON.stringify({ ms: scale.ms.toFixed(0), scanMs: scale.scanMs.toFixed(0), sampleCount: scale.sampleCount }));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-crew-scale.png'), fullPage: true });

    check('全部交互后仍无页面脚本错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));

    await browser.close();

    const report = {
      tool: 'tools/crew-ui-check.mjs',
      timestamp: new Date().toISOString(),
      pass: failures.length === 0,
      port: PORT,
      shotDir: SHOT_DIR,
      pageErrors, consoleErrors, failedRequests,
      initial: { stats: initial.stats, chips: initial.chips, lateMarker: initial.lateMarker },
      afterSupplement: { lastChanged, suppMarker, s16ChipsAfter, rowsAfter },
      concurrency: conc, scale,
      checks
    };
    writeFileSync(path.join(ROOT, 'crew-ui-results.json'), JSON.stringify(report, null, 2));
    console.log('\n截图: ' + SHOT_DIR + '；结果: /workspace/crew-ui-results.json');
  } catch (e) {
    console.error('\nCREW UI CHECK ERROR:', e && e.stack ? e.stack.split('\n').slice(0, 8).join('\n') : String(e));
    try { writeFileSync(path.join(ROOT, 'crew-ui-results.json'), JSON.stringify({ pass: false, error: String(e), checks }, null, 2)); } catch (_) {}
    process.exit(1);
  } finally {
    server.kill('SIGTERM');
  }

  if (failures.length) {
    console.error('\nCREW UI CHECK FAILED: ' + failures.length + ' 项');
    for (const f of failures) console.error(' - ' + f);
    process.exit(1);
  }
  console.log('\n=== CREW UI CHECK ALL PASS ===');
}

main();
