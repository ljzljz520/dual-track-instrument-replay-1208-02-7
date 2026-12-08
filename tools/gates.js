#!/usr/bin/env node
/*!
 * 量化验收门禁（零依赖，Node 18+）：
 *   perf    —— 连续开关 500 份 64KiB 双轨试带，
 *              测量“结束标记收齐 → 最终状态可见（帧回调）”的 P95 < 65ms
 *   memory  —— 暂停状态关窗后常驻内存(RSS)较打开前增量 ≤ 12 MiB
 *   all     —— 两者都跑（npm test 调用）
 *
 * 建议在双核约束下运行：taskset -c 0,1 node --expose-gc tools/gates.js all
 */
const DTRCore = require('../src/dtr-core.js');
const DTRReplay = require('../src/replay-window.js');
const DTRExample = require('../src/example-tape.js');

const CYCLES = 500;
const TAPE_BYTES = 64 * 1024;
const P95_LIMIT_MS = 65;
const RSS_LIMIT_MIB = 12;

function mib(bytes) { return bytes / (1024 * 1024); }
function gc() { if (typeof global.gc === 'function') global.gc(); }

/**
 * Node 侧渲染视图：执行与浏览器卡片相同的图表几何投影与明细表字符串工作量，
 * 使 end→commit 的计时覆盖控制器 + 状态构建 + 渲染准备，而不只是解析。
 * 真实 Canvas/DOM 像素路径由 test/ui-check.mjs（Playwright）在浏览器中验证。
 */
function createNodeView() {
  let sink = 0;
  return {
    render(snap) {
      for (const t of snap.tracks) {
        const geom = DTRCore.computeChartGeometry(t.points, 624, 268);
        for (const p of geom.path) sink += p[0] + p[1];
        const cap = Math.min(80, t.points.length);
        for (let i = 0; i < cap; i++) {
          const p = t.points[t.points.length - 1 - i];
          sink += p.tUs.length + (p.v | 0);
        }
      }
    },
    destroy() { sink = 0; },
    getSink() { return sink; }
  };
}

async function runPerfGate() {
  console.log('\n[perf] 连续开关 ' + CYCLES + ' 份 ' + (TAPE_BYTES / 1024) + 'KiB 双轨试带 …');
  const result = await DTRReplay.runOpenCloseBenchmark({
    cycles: CYCLES,
    targetBytes: TAPE_BYTES,
    createView: () => createNodeView(),
    buildTape: (seed, size) => DTRCore.buildBenchTape(seed, size)
  });

  const v = result.visible;
  const c = result.commit;
  const pad = (s, n) => String(s).padStart(n);
  console.log('  结束标记 → 最终状态可见（含下一帧调度）:');
  console.log('    P50=' + pad(v.p50.toFixed(3), 9) + ' ms  P95=' + pad(v.p95.toFixed(3), 9)
    + ' ms  P99=' + pad(v.p99.toFixed(3), 9) + ' ms  Max=' + pad(v.max.toFixed(3), 9)
    + ' ms  Mean=' + pad(v.mean.toFixed(3), 9) + ' ms');
  console.log('  结束标记 → 状态提交/渲染完成（同步）:');
  console.log('    P50=' + pad(c.p50.toFixed(3), 9) + ' ms  P95=' + pad(c.p95.toFixed(3), 9)
    + ' ms  Max=' + pad(c.max.toFixed(3), 9) + ' ms');
  console.log('  单轮 open+visible+close 墙钟 P95 =', result.cycleWall.p95.toFixed(3), 'ms');

  const okVisible = v.p95 < P95_LIMIT_MS;
  const okCommit = c.p95 < P95_LIMIT_MS;
  console.log('  门禁: 可见 P95 < ' + P95_LIMIT_MS + ' ms → ' + (okVisible ? 'PASS' : 'FAIL')
    + '；提交 P95 → ' + (okCommit ? 'PASS' : 'FAIL'));
  return { ok: okVisible && okCommit, result };
}

function runMemoryGate() {
  console.log('\n[memory] 暂停时关窗 RSS 增量门禁（阈值 +' + RSS_LIMIT_MIB + ' MiB）…');
  gc();
  const scenario = DTRExample.buildScenario();
  const before = process.memoryUsage().rss;

  // 规格场景：打开示例 → 轨2停在样点字节中间（等待续传）→ 直接关窗
  const view = createNodeView();
  const session = new DTRReplay.ReplaySession({ view });
  const snap = session.load(scenario.prefix, { name: 'memory-scenario.dtr' });
  const t1 = snap.tracks[0], t2 = snap.tracks[1];
  const statesOk = t1.statusText === '无采样' && t1.confirmedCount === 0
    && t2.statusText === '等待续传' && t2.confirmedCount === scenario.pause.confirmedBeforePause;
  console.log('  关窗前状态: 轨1「' + t1.statusText + '」(' + t1.confirmedCount + ' 点)；'
    + '轨2「' + t2.statusText + '」(' + t2.confirmedCount + '/' + t2.expectedCount + ' 点，'
    + '当前样点 ' + t2.partialRecordBytes + '/16 字节)');
  if (!statesOk) {
    console.log('  状态不符规格，内存门禁终止');
    return { ok: false };
  }
  const viewSink = view.getSink(); // close() 会调用 view.destroy() 清零汇流，须先取样
  session.close();
  gc();
  const afterClose = process.memoryUsage().rss;
  const deltaMiB = mib(afterClose - before);
  console.log('  RSS 打开前 = ' + mib(before).toFixed(2) + ' MiB；关窗+GC 后 = ' + mib(afterClose).toFixed(2)
    + ' MiB；增量 = ' + (deltaMiB >= 0 ? '+' : '') + deltaMiB.toFixed(3) + ' MiB'
    + '（视图汇流校验值 ' + viewSink + '）');

  // 加强：500 次“暂停打开→关窗”循环后的累计增长（泄漏检查）
  gc();
  const beforeLoop = process.memoryUsage().rss;
  for (let i = 0; i < CYCLES; i++) {
    const vw = createNodeView();
    const s = new DTRReplay.ReplaySession({ view: vw });
    s.load(scenario.prefix, { name: 'mem-' + i + '.dtr' });
    s.close();
    if (i % 100 === 99) gc();
  }
  gc();
  const afterLoop = process.memoryUsage().rss;
  const loopGrowthMiB = mib(afterLoop - beforeLoop);
  console.log('  500 次暂停开/关循环后 RSS 增长 = ' + loopGrowthMiB.toFixed(3) + ' MiB');

  const okSingle = deltaMiB <= RSS_LIMIT_MIB;
  const okLoop = loopGrowthMiB <= RSS_LIMIT_MIB;
  console.log('  门禁: 单次暂停关窗增量 ≤ ' + RSS_LIMIT_MIB + ' MiB → ' + (okSingle ? 'PASS' : 'FAIL')
    + '；500 循环增长 ≤ ' + RSS_LIMIT_MIB + ' MiB → ' + (okLoop ? 'PASS' : 'FAIL'));
  return { ok: okSingle && okLoop, deltaMiB, loopGrowthMiB };
}

async function main() {
  const mode = process.argv[2] || 'all';
  let ok = true;
  if (mode === 'perf' || mode === 'all') {
    const r = await runPerfGate();
    ok = ok && r.ok;
  }
  if (mode === 'memory' || mode === 'all') {
    const r = runMemoryGate();
    ok = ok && r.ok;
  }
  console.log('\n' + (ok ? '=== GATES PASS ===' : '=== GATES FAIL ==='));
  process.exit(ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { runPerfGate, runMemoryGate };
