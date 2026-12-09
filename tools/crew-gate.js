#!/usr/bin/env node
'use strict';
/*!
 * 班组工时复核 · 验收门禁（零依赖）
 *
 * 验收条款：
 *   1. 24 个班次逐一对回 24 张门牌打卡（双射）；一张交班签迟到恰好 3000ms 且归 S13；
 *      S04 实际退场 15m、S08 确认空台、S12 传输暂停 4m 待核、S16 缺凭据待核；
 *      未知时间门牌 DP-UNKNOWN-TIME 进 unresolved，不计给任何班次。
 *   2. 十人同时查询同一天 + 3,000,000 采样：四核（taskset -c 0-3）下首张完整工时表 ≤ 2000ms，
 *      10 份结果指纹一致（服务端共享一次构建）。
 *   3. 补签 S16 后 changedShiftIds 恰为 ['S16']，其余 23 行指纹逐行不变。
 *
 * 运行：
 *   node tools/crew-gate.js                 # 本机默认核数
 *   taskset -c 0-3 node tools/crew-gate.js  # 四核约束（子进程 server 继承亲和性）
 *   CREW_GATE_PORT=8141 node tools/crew-gate.js
 * 输出：crew-bench-results.json；任何门禁失败 exit 1。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const Review = require('../src/crew-review.js');
const CrewData = require('../src/crew-data.js');

const ROOT = path.resolve(__dirname, '..');
const DATE = Review.constants.DEFAULT_DATE;
const SLA_MS = Review.constants.QUERY_SLA_MS;
const USERS = Review.constants.CONCURRENT_USERS;
const SAMPLES = Review.constants.SAMPLE_TARGET;
const portArgIdx = process.argv.indexOf('--port');
const PORT = Number(process.env.CREW_GATE_PORT || (portArgIdx >= 0 ? process.argv[portArgIdx + 1] : 8141) || 8141);
const BASE = 'http://127.0.0.1:' + PORT;

const checks = [];
const metrics = {};
function check(id, name, cond, detail) {
  const ok = !!cond;
  checks.push({ id, name, ok, detail: detail === undefined ? '' : String(detail) });
  console.log((ok ? '  PASS ' : '  FAIL ') + id + ' ' + name + (detail !== undefined ? ' — ' + detail : ''));
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function row(ts, id) { return ts.rows.find((r) => r.id === id); }
function fpOf(ts) { return Review.fingerprint(ts.rows.map((r) => r.fingerprint)); }

function detectAffinity() {
  try {
    const out = execFileSync('taskset', ['-pc', String(process.pid)], { encoding: 'utf8' }).trim();
    const m = out.match(/affinity list:\s*(.+)$/);
    return m ? m[1].trim() : out;
  } catch (_) {
    return 'taskset-unavailable';
  }
}

async function waitForHealth(server, label) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + '/api/crew/health');
      if (r.ok) return await r.json();
    } catch (_) {}
    if (server.exitCode !== null) throw new Error(label + ' 服务器进程提前退出 code=' + server.exitCode);
    await sleep(150);
  }
  throw new Error(label + ' 健康检查超时');
}

// ---------- Phase A：进程内冷构建 + 10 并发共享 ----------
async function phaseInProcess() {
  console.log('\n[A] 进程内：' + SAMPLES + ' 采样冷查询（建带 + 单遍扫描 + 工时表）');
  const affinity = detectAffinity();
  metrics.affinity = affinity;
  console.log('  CPU 亲和性: ' + affinity + '（逻辑核 ' + require('node:os').cpus().length + '）');

  // 组件计时（独立数据集）
  let t = performance.now();
  const dsScale = CrewData.buildCrewDay({ date: DATE, sampleCount: SAMPLES });
  metrics.datasetBuildMs = Number((performance.now() - t).toFixed(1));
  t = performance.now();
  const tsScale = Review.buildTimesheet(dsScale);
  metrics.tableBuildMs = Number((performance.now() - t).toFixed(1));
  check('A1', '规模带样点总数 = 3,000,000 且字节数正确',
    dsScale.meta.sampleTotal === SAMPLES && dsScale.dualTrack.bytes.length === 48000124,
    'samples=' + dsScale.meta.sampleTotal + ' bytes=' + dsScale.dualTrack.bytes.length +
    '；建带 ' + metrics.datasetBuildMs + 'ms；算表 ' + metrics.tableBuildMs + 'ms');
  check('A2', '规模带双轨 CRC 全通过', tsScale.scan.tracks.every((x) => x.crcOk),
    JSON.stringify(tsScale.scan.tracks.map((x) => ({ id: x.id, n: x.scannedCount, crc: x.crcOk }))));

  // 冷服务首表（与 HTTP 服务同构的 createDataset 工厂）
  const coldSvc = new Review.CrewReviewService({
    createDataset: (date, q) => CrewData.buildCrewDay({ date: date || DATE, sampleCount: q && q.sampleCount ? q.sampleCount : undefined })
  });
  t = performance.now();
  const coldTs = await coldSvc.queryDay(DATE, { sampleCount: SAMPLES });
  metrics.coldFirstTableMs = Number((performance.now() - t).toFixed(1));
  check('A3', '四核约束下首张完整工时表 ≤ ' + SLA_MS + 'ms（冷路径含建带）',
    metrics.coldFirstTableMs <= SLA_MS, metrics.coldFirstTableMs + 'ms');
  check('A4', '冷表叙事不变量（24 班 / 迟到 3000 / 待核 S12,S16）',
    coldTs.rows.length === 24 &&
    coldTs.summary.lateSigns[0].lateMs === 3000 &&
    JSON.stringify(coldTs.summary.pendingShiftIds) === JSON.stringify(['S12', 'S16']),
    'confirmed=' + coldTs.summary.confirmedCount + ' pending=' + coldTs.summary.pendingShiftIds.join(','));

  // 10 并发：全新服务，同一 key 必须共享一次构建与同一对象
  const svc = new Review.CrewReviewService({
    createDataset: (date, q) => CrewData.buildCrewDay({ date: date || DATE, sampleCount: q && q.sampleCount ? q.sampleCount : undefined })
  });
  const start = performance.now();
  const results = await Promise.all(Array.from({ length: USERS }, () => svc.queryDay(DATE, { sampleCount: SAMPLES })));
  metrics.inprocessTenConcurrentWallMs = Number((performance.now() - start).toFixed(1));
  check('A5', USERS + ' 并发查询共享同一工时表对象（只构建一次）', results.every((x) => x === results[0]),
    'sameRef=' + results.every((x) => x === results[0]));
  const fp0 = fpOf(results[0]);
  check('A6', USERS + ' 份结果 24 行指纹完全一致', results.every((x) => fpOf(x) === fp0), fp0);
  check('A7', USERS + ' 并发总墙钟 ≤ ' + SLA_MS + 'ms', metrics.inprocessTenConcurrentWallMs <= SLA_MS,
    metrics.inprocessTenConcurrentWallMs + 'ms');
}

// ---------- Phase B：HTTP 服务 + 10 并发 3M ----------
async function phaseHttp(server) {
  console.log('\n[B] HTTP：启动 server.js → 10 并发 GET /api/crew/timesheet?samples=3000000');
  const health = await waitForHealth(server, 'crew-gate');
  check('B0', '/api/crew/health 返回 ok 与 SLA', health.ok === true && health.slaMs === SLA_MS, JSON.stringify(health));

  // 先取默认小表作为补签前指纹基线（补签作用于 date|0 键）
  const beforeRes = await fetch(BASE + '/api/crew/timesheet?date=' + DATE);
  const before = await beforeRes.json();
  check('B1', '默认工时表 24 行且 S16 待核', before.rows.length === 24 && row(before, 'S16').statusKey === 'PENDING',
    'rows=' + before.rows.length);
  const beforeFp = new Map(before.rows.map((r) => [r.id, r.fingerprint]));

  // 静态资源
  const page = await fetch(BASE + '/crew.html');
  const pageText = await page.text();
  check('B2', '/crew.html 200 且含复核页标题与挂载点', page.status === 200 && pageText.includes('班组工时复核') && pageText.includes('CrewUI.mountCrewApp'),
    'status=' + page.status);
  for (const asset of ['src/crew-ui.js', 'src/crew-review.js', 'src/crew-data.js', 'styles.css', 'index.html']) {
    const r = await fetch(BASE + '/' + asset);
    check('B3-' + asset, '静态资源可达 ' + asset, r.status === 200, 'status=' + r.status);
  }
  const alias = await fetch(BASE + '/api/timesheet?date=' + DATE);
  const aliasJson = await alias.json();
  check('B4', '兼容别名 /api/timesheet 可用', alias.status === 200 && aliasJson.rows.length === 24, 'status=' + alias.status);

  // 10 并发规模查询，逐请求记录到达时刻
  const start = performance.now();
  const calls = Array.from({ length: USERS }, (_, i) => (async () => {
    const t0 = performance.now();
    const res = await fetch(BASE + '/api/crew/timesheet?date=' + DATE + '&samples=' + SAMPLES);
    const json = await res.json();
    return { i, status: res.status, reqMs: Number((performance.now() - t0).toFixed(1)), arrivalMs: Number((performance.now() - start).toFixed(1)), json };
  })());
  const responses = await Promise.all(calls);
  const arrivals = responses.map((r) => r.arrivalMs).sort((a, b) => a - b);
  metrics.httpFirstResponseMs = arrivals[0];
  metrics.httpLastResponseMs = arrivals[arrivals.length - 1];
  metrics.httpPerRequestMs = responses.map((r) => r.reqMs);
  check('B5', USERS + ' 个 HTTP 请求全部 200', responses.every((r) => r.status === 200),
    responses.map((r) => r.status).join(','));
  check('B6', '四核下首张完整 3M 工时表 HTTP 可见 ≤ ' + SLA_MS + 'ms',
    metrics.httpFirstResponseMs <= SLA_MS, 'first=' + metrics.httpFirstResponseMs + 'ms last=' + metrics.httpLastResponseMs + 'ms');
  const j0 = responses[0].json;
  check('B7', 'HTTP 规模表 sampleCount=3,000,000 且扫描 CRC 通过',
    j0.summary.sampleCount === SAMPLES && j0.scan.ok && j0.scan.tracks.every((t) => t.crcOk),
    'sampleCount=' + j0.summary.sampleCount);
  const httpFp = fpOf(j0);
  check('B8', '10 份 HTTP 工时表指纹一致', responses.every((r) => fpOf(r.json) === httpFp), httpFp);

  // 叙事不变量（在 HTTP 响应上逐条）
  check('N1', '24 班 + 门牌双射 MP-01..24',
    j0.rows.length === 24 && j0.summary.doorMatchedCount === 24 && j0.summary.doorBijective === true &&
    new Set(j0.rows.map((r) => r.door && r.door.eventId)).size === 24,
    'doorMatched=' + j0.summary.doorMatchedCount + ' bijective=' + j0.summary.doorBijective);
  const s13 = row(j0, 'S13');
  check('N2', '迟到交接签恰好 3000ms 且归 S13（clock 13:00:03），S14 正常',
    s13.handover && s13.handover.eventId === 'HS-13' && s13.handover.lateMs === 3000 &&
    s13.handover.clock === '13:00:03' && row(j0, 'S14').handover.eventId === 'HS-14',
    JSON.stringify(j0.summary.lateSigns));
  const s04 = row(j0, 'S04');
  check('N3', 'S04 实际退场段 15 分钟且班次通过',
    !!s04.segments.find((s) => s.kind === 'actual-exit' && s.label === '实际退场' && s.minutes === 15) &&
    s04.statusKey === 'CONFIRMED', 'work=' + s04.workMinutes);
  const s08 = row(j0, 'S08');
  check('N4', 'S08 确认空台段 60 分钟且 TRK1 全零 CRC 正常',
    !!s08.segments.find((s) => s.kind === 'empty-stage' && s.label === '确认空台' && s.minutes === 60) &&
    s08.dtr.track1.count === s08.dtr.track1.zeroCount && s08.dtr.track1.crcOk,
    'zeros=' + s08.dtr.track1.zeroCount + '/' + s08.dtr.track1.count);
  const s12 = row(j0, 'S12');
  check('N5', 'S12 传输暂停 4 分钟 → 待核 4 分钟；S13 不被连带（pending=0, work=60）',
    !!s12.segments.find((s) => s.kind === 'transmission-pause' && s.minutes === 4) &&
    s12.statusKey === 'PENDING' && s12.pendingMinutes === 4 &&
    row(j0, 'S13').pendingMinutes === 0 && row(j0, 'S13').workMinutes === 60,
    'S12 pending=' + s12.pendingMinutes);
  const s16 = row(j0, 'S16');
  check('N6', 'S16 缺交班签 → 缺凭据段 5 分钟且待核',
    !!s16.segments.find((s) => s.kind === 'missing-credential' && s.minutes === 5) &&
    s16.statusKey === 'PENDING' && s16.handover === null, 'status=' + s16.statusKey);
  const u = j0.unresolved[0];
  check('N7', '未知时间门牌 DP-UNKNOWN-TIME 保持待核且不出现在任何班次',
    j0.unresolved.length === 1 && u.eventId === 'DP-UNKNOWN-TIME' && u.reason === 'UNKNOWN_TIME' &&
    JSON.stringify(j0.rows).indexOf('DP-UNKNOWN-TIME') === -1, JSON.stringify(u).slice(0, 160));

  // 补签：只改 S16
  console.log('\n[C] POST /api/crew/supplement {shiftId:S16}');
  const pr = await fetch(BASE + '/api/crew/supplement', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: DATE, shiftId: 'S16', signer: '门禁补签' })
  });
  const pres = await pr.json();
  check('C1', '补签 HTTP 200 且 changedShiftIds 恰为 [S16]',
    pr.status === 200 && pres.ok === true && JSON.stringify(pres.changedShiftIds) === JSON.stringify(['S16']),
    'status=' + pr.status + ' changed=' + JSON.stringify(pres.changedShiftIds));
  const after = pres.timesheet;
  const afterS16 = row(after, 'S16');
  check('C2', 'S16 补签后复核通过且带 supplemental 标记',
    afterS16.statusKey === 'CONFIRMED' && afterS16.handover && afterS16.handover.supplemental === true &&
    afterS16.handover.signer === '门禁补签' && afterS16.segments.length === 0,
    afterS16.statusText + ' / ' + (afterS16.handover && afterS16.handover.eventId));
  let drift = [];
  for (const r of after.rows) {
    if (r.id === 'S16') continue;
    if (r.fingerprint !== beforeFp.get(r.id)) drift.push(r.id);
  }
  check('C3', '其余 23 个班次指纹与补签前逐行一致（补签只改变相应班次）', drift.length === 0,
    drift.length ? '漂移: ' + drift.join(',') : '23/23 未变');
  const reGet = await (await fetch(BASE + '/api/crew/timesheet?date=' + DATE)).json();
  check('C4', '补签结果在后续 GET 中保持（服务缓存已更新）', row(reGet, 'S16').statusKey === 'CONFIRMED',
    row(reGet, 'S16').statusKey);
}

async function main() {
  console.log('=== 班组工时复核验收门禁 ===');
  console.log('Node ' + process.version + ' | ' + process.platform + '/' + process.arch +
    ' | 端口 ' + PORT + ' | SLA ' + SLA_MS + 'ms | 并发 ' + USERS + ' | 采样 ' + SAMPLES);

  await phaseInProcess();

  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });

  let exitCode = 0;
  try {
    await phaseHttp(server);
  } catch (e) {
    check('X0', '门禁执行无异常', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e));
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    if (server.exitCode === null) server.kill('SIGKILL');
  }

  const failed = checks.filter((c) => !c.ok);
  const report = {
    tool: 'tools/crew-gate.js',
    timestamp: new Date().toISOString(),
    pass: failed.length === 0,
    slaMs: SLA_MS,
    concurrentUsers: USERS,
    sampleTarget: SAMPLES,
    environment: {
      node: process.version, platform: process.platform, arch: process.arch,
      cpuLogical: require('node:os').cpus().length, affinity: metrics.affinity || detectAffinity()
    },
    metrics,
    checks
  };
  fs.writeFileSync(path.join(ROOT, 'crew-bench-results.json'), JSON.stringify(report, null, 2));
  console.log('\n结果已写入 crew-bench-results.json（' + checks.length + ' 项检查，' + failed.length + ' 项失败）');
  if (serverLog && failed.length) {
    console.log('\n--- server 日志（尾部）---\n' + serverLog.split('\n').slice(-15).join('\n'));
  }
  if (failed.length) {
    console.error('\nCREW GATE FAILED:');
    for (const f of failed) console.error(' - [' + f.id + '] ' + f.name + (f.detail ? ' — ' + f.detail : ''));
    process.exit(1);
  }
  console.log('\n=== CREW GATE PASS ===');
}

main().catch((e) => { console.error(e); process.exit(1); });
