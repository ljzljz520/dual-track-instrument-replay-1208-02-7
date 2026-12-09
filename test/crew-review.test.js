'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const Review = require('../src/crew-review.js');
const CrewData = require('../src/crew-data.js');
const DTRCore = require('../src/dtr-core.js');

const DATE = '2026-12-08';
const C = Review.constants;

function buildDefault() {
  const ds = CrewData.buildCrewDay({ date: DATE });
  return { ds, ts: Review.buildTimesheet(ds) };
}
function row(ts, id) { return ts.rows.find((r) => r.id === id); }

test('数据集：24 个班次、24 张门牌打卡一一对应，两组各 24×2 条上下台打卡', () => {
  const ds = CrewData.buildCrewDay();
  assert.equal(ds.shifts.length, 24);
  assert.equal(ds.planted.doorCount, 24);
  const doors = ds.events.doorPunches.filter((e) => Number.isFinite(e.t));
  assert.equal(doors.length, 24);
  assert.deepEqual(ds.shifts.map((s) => s.doorplate), doors.map((e) => e.doorplate).sort());
  assert.equal(ds.events.stagePunches.length, 24 * 2 * 2);
  assert.equal(ds.events.handoverSigns.length, 23); // S16 缺签
  assert.ok(ds.events.doorPunches.some((e) => e.id === CrewData.constants.UNKNOWN_TIME_DOOR_ID && e.t === null));
});

test('24 班逐一对回门牌打卡：每行恰好一个门牌匹配且构成双射', () => {
  const { ts } = buildDefault();
  assert.equal(ts.rows.length, 24);
  assert.equal(ts.summary.doorMatchedCount, 24);
  assert.equal(ts.summary.doorBijective, true);
  const eventIds = new Set();
  const plates = new Set();
  for (const r of ts.rows) {
    assert.ok(r.door, r.id + ' 缺少门牌匹配');
    assert.match(r.door.eventId, /^DP-\d{2}$/);
    assert.match(r.door.doorplate, /^MP-\d{2}$/);
    assert.equal(r.door.doorplate, r.doorplate);
    assert.ok(Math.abs(r.door.offsetMs) <= 5000);
    assert.ok(!eventIds.has(r.door.eventId));
    eventIds.add(r.door.eventId);
    plates.add(r.door.doorplate);
  }
  assert.equal(eventIds.size, 24);
  assert.equal(plates.size, 24);
  assert.equal(row(ts, 'S01').door.clock, '00:00:02');
  assert.equal(row(ts, 'S24').door.doorplate, 'MP-24');
});

test('一张交班签迟到 3 秒：仍对回 S13 并标记 lateMs=3000，不误配 S14', () => {
  const { ts } = buildDefault();
  assert.equal(ts.summary.lateSignCount, 1);
  assert.deepEqual(ts.summary.lateSigns, [{ shiftId: 'S13', eventId: 'HS-13', lateMs: 3000, clock: '13:00:03' }]);
  const s13 = row(ts, 'S13');
  assert.ok(s13.handover);
  assert.equal(s13.handover.eventId, 'HS-13');
  assert.equal(s13.handover.late, true);
  assert.equal(s13.handover.lateMs, 3000);
  assert.equal(s13.handover.offsetMs, 3000);
  assert.equal(s13.statusKey, 'CONFIRMED'); // 3s 在 5s 容差内，班次仍可复核通过
  const s14 = row(ts, 'S14');
  assert.equal(s14.handover.eventId, 'HS-14');
  assert.equal(s14.handover.late, false);
  assert.equal(s14.handover.lateMs, 0);
  // 迟到签的事件 id 只出现在 S13
  assert.ok(JSON.stringify(s14).indexOf('HS-13') === -1);
});

test('三类状态可区分：S04 实际退场 / S08 确认空台 / S12 传输暂停', () => {
  const { ds, ts } = buildDefault();

  const s04 = row(ts, 'S04');
  const exitSeg = s04.segments.find((s) => s.kind === C.SEGMENT_KIND.ACTUAL_EXIT);
  assert.ok(exitSeg, 'S04 应有实际退场段');
  assert.equal(exitSeg.label, '实际退场');
  assert.equal(exitSeg.minutes, 15);
  assert.equal(exitSeg.state, 'ok');
  assert.equal(s04.statusKey, 'CONFIRMED');
  assert.ok(s04.workMinutes <= 46 && s04.workMinutes >= 44); // 45:00 退场 + 签 30s
  assert.ok(s04.groups.G1.exit && s04.groups.G2.exit);

  const s08 = row(ts, 'S08');
  const emptySeg = s08.segments.find((s) => s.kind === C.SEGMENT_KIND.EMPTY_STAGE);
  assert.ok(emptySeg, 'S08 应有确认空台段');
  assert.equal(emptySeg.label, '确认空台');
  assert.equal(emptySeg.minutes, 60);
  assert.equal(s08.dtr.track1.count, s08.dtr.track1.zeroCount);
  assert.ok(s08.dtr.track1.count > 0);
  assert.equal(s08.dtr.track1.crcOk, true);
  // 大带中 S08 桶为 25000 个全零状态点；小带至少 12 个
  assert.ok(s08.dtr.track1.count >= 12);

  const s12 = row(ts, 'S12');
  const pauseSeg = s12.segments.find((s) => s.kind === C.SEGMENT_KIND.TRANSMISSION_PAUSE);
  assert.ok(pauseSeg, 'S12 应有传输暂停段');
  assert.equal(pauseSeg.label, '传输暂停');
  assert.equal(pauseSeg.minutes, 4);
  assert.equal(pauseSeg.partialRecordBytes, 11);
  assert.equal(pauseSeg.state, 'review');
  assert.equal(s12.statusKey, 'PENDING');
  assert.equal(s12.pendingMinutes, 4);
  assert.ok(s12.dtr.track2.maxGapUs > 200_000_000); // 扫描到约 4 分钟时间戳空洞
  const pauseFact = ds.dualTrack.pauses[0];
  assert.equal(pauseFact.shiftId, 'S12');
});

test('缺凭据段定位：S16 无交班签 → 班末 5 分钟 missing-credential 且待核', () => {
  const { ts } = buildDefault();
  const s16 = row(ts, 'S16');
  const miss = s16.segments.find((s) => s.kind === C.SEGMENT_KIND.MISSING_CREDENTIAL);
  assert.ok(miss);
  assert.equal(miss.label, '缺凭据');
  assert.equal(miss.minutes, 5);
  assert.deepEqual(miss.missing, ['handoverSign']);
  assert.equal(s16.statusKey, 'PENDING');
  assert.equal(s16.handover, null);
  assert.deepEqual(ts.summary.pendingShiftIds, ['S12', 'S16']);
});

test('未知时间保持待核：DP-UNKNOWN-TIME 进 unresolved，不被计给任何班次', () => {
  const { ts } = buildDefault();
  assert.equal(ts.unresolved.length, 1);
  const u = ts.unresolved[0];
  assert.equal(u.eventId, CrewData.constants.UNKNOWN_TIME_DOOR_ID);
  assert.equal(u.reason, C.UNRESOLVED_REASON.UNKNOWN_TIME);
  assert.equal(u.t, null);
  // 任何班次的任何证据引用都不得包含该未知事件
  const allRowJson = JSON.stringify(ts.rows);
  assert.ok(allRowJson.indexOf(CrewData.constants.UNKNOWN_TIME_DOOR_ID) === -1);
  // S12 的 4 分钟暂停只暂扣 S12：相邻 S13 待核分钟为 0、工时仍为 60
  assert.equal(row(ts, 'S13').pendingMinutes, 0);
  assert.equal(row(ts, 'S13').workMinutes, 60);
  assert.equal(row(ts, 'S11').pendingMinutes, 0);
});

test('匹配器直接验证：合成的 3 秒迟到签归本班；无时间事件与窗外事件待核', () => {
  const dayStart = Review.dateToDayStartMs('2026-12-08');
  const shifts = [
    { id: 'T01', index: 0, planStartMs: dayStart, planEndMs: dayStart + 3600000, doorplate: 'MP-T1', groupIds: ['G1'] },
    { id: 'T02', index: 1, planStartMs: dayStart + 3600000, planEndMs: dayStart + 7200000, doorplate: 'MP-T2', groupIds: ['G1'] }
  ];
  const events = {
    doorPunches: [
      { id: 'D1', kind: 'door', doorplate: 'MP-T1', t: dayStart + 2000 },
      { id: 'D2', kind: 'door', doorplate: 'MP-T2', t: dayStart + 3600000 + 2000 },
      { id: 'D-U', kind: 'door', doorplate: 'MP-??', t: null }
    ],
    stagePunches: [
      { id: 'E1', kind: 'enter', groupId: 'G1', t: dayStart + 45000 },
      { id: 'X1', kind: 'exit', groupId: 'G1', t: dayStart + 3560000 }
    ],
    handoverSigns: [
      { id: 'H1-late', kind: 'handover', t: dayStart + 3600000 + 3000 }, // T01 班末 +3s
      { id: 'H-orphan', kind: 'handover', t: dayStart + 99 * 3600000 }  // 完全窗外
    ]
  };
  const m = Review.matchEvidence(shifts, events);
  assert.equal(m.handovers.get('T01').eventId, 'H1-late');
  assert.equal(m.handovers.get('T01').lateMs, 3000);
  assert.equal(m.handovers.has('T02'), false);
  const reasons = m.unmatched.map((u) => u.eventId + ':' + u.reason).sort();
  assert.deepEqual(reasons, ['D-U:UNKNOWN_TIME', 'H-orphan:OUTSIDE_WINDOW']);
});

test('补签后只改变相应班次：服务指纹变化集合恰为 [S16]，其余 23 行深相等', () => {
  const svc = new Review.CrewReviewService({
    createDataset: (date) => CrewData.buildCrewDay({ date })
  });
  const before = svc.reviewNow(DATE);
  const beforeRows = new Map(before.rows.map((r) => [r.id, r]));
  assert.equal(beforeRows.get('S16').statusKey, 'PENDING');

  const result = svc.supplementSign(DATE, { shiftId: 'S16', signer: '班长·赵珩' });
  assert.deepEqual(result.changedShiftIds, ['S16']);
  assert.ok(result.addedEventId.startsWith('HS-SUP-'));

  const after = result.timesheet;
  const s16 = row(after, 'S16');
  assert.equal(s16.statusKey, 'CONFIRMED');
  assert.ok(s16.handover);
  assert.equal(s16.handover.supplemental, true);
  assert.equal(s16.handover.signer, '班长·赵珩');
  assert.equal(s16.segments.length, 0);

  for (const r of after.rows) {
    if (r.id === 'S16') continue;
    assert.deepStrictEqual(r, beforeRows.get(r.id), r.id + ' 补签后不应变化');
  }
  // 再次查询命中缓存且反映补签
  const cached = svc.queryDay(DATE);
  return cached.then((ts) => assert.equal(row(ts, 'S16').statusKey, 'CONFIRMED'));
});

test('十人同时查询同一天：10 个调用共享同一次构建，结果逐行一致', async () => {
  const svc = new Review.CrewReviewService({
    createDataset: (date) => CrewData.buildCrewDay({ date })
  });
  const promises = Array.from({ length: 10 }, () => svc.queryDay(DATE));
  const results = await Promise.all(promises);
  assert.equal(results.length, 10);
  assert.equal(results[0], results[1]); // in-flight + 缓存共享同一工时表
  const fp0 = Review.fingerprint(results[0].rows.map((r) => r.fingerprint));
  for (const ts of results) {
    assert.equal(ts.rows.length, 24);
    assert.equal(Review.fingerprint(ts.rows.map((r) => r.fingerprint)), fp0);
  }
});

test('三百万条采样：规模档计数精确、CRC 全通过，单遍工时表构建 ≤2000ms', () => {
  const ds = CrewData.buildCrewDay({ sampleCount: C.SAMPLE_TARGET });
  assert.equal(ds.meta.sampleTotal, 3_000_000);
  assert.equal(ds.dualTrack.counts.track1, 600_000);
  assert.equal(ds.dualTrack.counts.track2, 2_400_000);
  assert.equal(ds.dualTrack.bytes.length, 48_000_124);

  // 既有 DTR 解析器对小规模同族带已验证；规模带用快速扫描器并核对 CRC
  const t0 = process.hrtime.bigint();
  const ts = Review.buildTimesheet(ds);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms <= C.QUERY_SLA_MS, '3M 采样工时表构建耗时 ' + ms.toFixed(0) + 'ms 超过 2000ms');
  assert.equal(ts.summary.sampleCount, 3_000_000);
  assert.equal(ts.scan.ok, true);
  assert.deepEqual(ts.scan.tracks.map((t) => t.crcOk), [true, true]);
  assert.deepEqual(ts.summary.pendingShiftIds, ['S12', 'S16']);
  assert.equal(ts.summary.lateSigns[0].lateMs, 3000);
  const s12 = row(ts, 'S12');
  assert.ok(s12.dtr.track2.maxGapUs >= 239_000_000 && s12.dtr.track2.maxGapUs <= 242_000_000);
  const s08 = row(ts, 'S08');
  assert.equal(s08.dtr.track1.count, 25_000);
  assert.equal(s08.dtr.track1.zeroCount, 25_000);

  // 规模带本身是合法 DTRTAPE1（头部/轨计数可被核心解析器读取；不全量物化）
  const head = DTRCore.parseAll(ds.dualTrack.bytes.slice(0, 32));
  assert.equal(head.header.trackCount, 2);
});

test('HTTP API：服务端工时表 + 10 并发 300 万查询 + 补签仅改 S16', async (t) => {
  const PORT = 8137;
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: 'ignore'
  });
  t.after(() => { try { server.kill('SIGTERM'); } catch (_) {} });

  const base = 'http://127.0.0.1:' + PORT;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(base + '/api/crew/health'); if (r.ok) break; } catch (_) {}
    await new Promise((r) => setTimeout(r, 200));
  }

  const health = await (await fetch(base + '/api/crew/health')).json();
  assert.equal(health.ok, true);

  const before = await (await fetch(base + '/api/crew/timesheet?date=' + DATE)).json();
  assert.equal(before.rows.length, 24);
  assert.equal(row(before, 'S13').handover.lateMs, 3000);
  assert.equal(row(before, 'S16').statusKey, 'PENDING');
  const beforeFp = new Map(before.rows.map((r) => [r.id, r.fingerprint]));

  // 十人同时查询同一天的 300 万采样
  const t0 = performance.now();
  const responses = await Promise.all(Array.from({ length: 10 }, () =>
    fetch(base + '/api/crew/timesheet?date=' + DATE + '&samples=3000000').then((r) => r.json())));
  const wall = performance.now() - t0;
  assert.equal(responses.length, 10);
  for (const j of responses) {
    assert.equal(j.rows.length, 24);
    assert.equal(j.summary.sampleCount, 3_000_000);
    assert.equal(j.summary.lateSigns[0].lateMs, 3000);
  }
  const fp0 = Review.fingerprint(responses[0].rows.map((r) => r.fingerprint));
  for (const j of responses) assert.equal(Review.fingerprint(j.rows.map((r) => r.fingerprint)), fp0);
  assert.ok(wall < 5000, '10 并发 3M HTTP 总墙钟 ' + wall.toFixed(0) + 'ms 异常');

  // 补签 API
  const pr = await fetch(base + '/api/crew/supplement', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: DATE, shiftId: 'S16', signer: 'HTTP 补签' })
  });
  assert.equal(pr.status, 200);
  const pres = await pr.json();
  assert.deepEqual(pres.changedShiftIds, ['S16']);
  const after = pres.timesheet;
  assert.equal(row(after, 'S16').statusKey, 'CONFIRMED');
  assert.equal(row(after, 'S16').handover.signer, 'HTTP 补签');
  for (const r of after.rows) {
    if (r.id === 'S16') continue;
    assert.equal(r.fingerprint, beforeFp.get(r.id), r.id + ' 经 HTTP 补签后指纹不应变化');
  }

  const again = await (await fetch(base + '/api/crew/timesheet?date=' + DATE)).json();
  assert.equal(row(again, 'S16').statusKey, 'CONFIRMED');
});
