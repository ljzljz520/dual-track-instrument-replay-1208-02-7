/*!
 * CrewData —— 班组工时复核的确定性当日数据集（浏览器与 Node 共用）。
 *
 * 复核日 2026-12-08（UTC+8），24 个逐时班次 S01..S24：
 *   - 24 张门牌打卡 MP-01..MP-24 与班次门牌一一对应；
 *   - 两组人 G1/G2 各有上台、退场打卡（共 96 条）；
 *   - 24 张交班签中 S16 缺失（留待补签），S13 的交班签刻意迟到 3000ms；
 *   - 一条时间未知的门牌打卡（t=null），任何匹配都不得归入班次；
 *   - 双轨 DTRTAPE1 当日带：TRK1 空载状态通道、TRK2 采样通道；
 *     S04 植入“实际退场”（早退 15 分钟），S08 植入“确认空台”（TRK1 全 0 且 CRC 通过），
 *     S12 植入“传输暂停”（TRK2 4 分钟时间戳空洞 + 字节中间暂停事件，partialBytes=11）。
 *
 * 规模档 sampleTotal=3_000_000：TRK1 600_000 + TRK2 2_400_000，
 * 直接按 DTRTAPE1 布局写 Buffer 并计算 CRC，不逐点建对象。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./dtr-core.js'), require('./crew-review.js'));
  } else {
    global.CrewData = factory(global.DTRCore, global.CrewReview);
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this),
function (DTRCore, CrewReview) {
  'use strict';

  const R = CrewReview.constants;
  const {
    DEFAULT_DATE, SHIFT_COUNT, SHIFT_MS, MS_PER_MINUTE, MS_PER_SECOND,
    DAY_US, HOUR_US
  } = R;

  const DATA_SEED = 20261208 ^ 0xC7E1;

  // 植入异常的班次下标（0-based）与量化值
  const LATE_SIGN_SHIFT_INDEX = 12;   // S13：交班签迟到 3 秒
  const LATE_SIGN_LATE_MS = 3000;
  const ACTUAL_EXIT_SHIFT_INDEX = 3;  // S04：两组 45 分钟即退场（早 15 分钟）
  const ACTUAL_EXIT_AT_MIN = 45;      // 班次开始后第 45 分钟退场
  const EMPTY_STAGE_SHIFT_INDEX = 7;  // S08：TRK1 整班全 0 → 确认空台
  const PAUSE_SHIFT_INDEX = 11;       // S12：12:12 起传输暂停 4 分钟
  const PAUSE_START_OFFSET_MS = 12 * MS_PER_MINUTE;
  const PAUSE_DURATION_MS = 4 * MS_PER_MINUTE;
  const PAUSE_PARTIAL_BYTES = 11;     // 与既有示例“切在第 11 字节”呼应
  const MISSING_SIGN_SHIFT_INDEX = 15; // S16：无交班签 → 缺凭据，等待补签
  const UNKNOWN_TIME_DOOR_ID = 'DP-UNKNOWN-TIME';

  const SCALE_TRACK1_COUNT = 600000;
  const SCALE_TRACK2_COUNT = 2400000;
  const SAMPLE_TARGET = 3000000;
  const SMALL_TRACK1_COUNT = 288;   // 每 5 分钟一个状态点
  const SMALL_TRACK2_COUNT = 1440;  // 每分钟一个采样点

  const GROUPS = [
    { id: 'G1', name: '一组 · 台上作业组', short: '一组', color: '#6ea8fe', members: ['周明', '吴迪', '郑岚'] },
    { id: 'G2', name: '二组 · 台上作业组', short: '二组', color: '#2dd4bf', members: ['陈默', '林乔', '高远'] }
  ];
  const LEADERS = ['赵珩', '钱进', '孙澜', '李舸', '周屿', '吴桐', '郑北', '王砚'];

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function shiftIdOf(index) { return 'S' + pad2(index + 1); }
  function doorplateOf(index) { return 'MP-' + pad2(index + 1); }

  function buildShifts(date, dayStartMs) {
    const ymd = date.replace(/-/g, '');
    const shifts = [];
    for (let i = 0; i < SHIFT_COUNT; i++) {
      const start = dayStartMs + i * SHIFT_MS;
      const end = start + SHIFT_MS;
      shifts.push({
        id: shiftIdOf(i),
        index: i,
        code: ymd + '-' + shiftIdOf(i),
        date,
        title: '第' + (i + 1) + '班 ' + pad2(i) + ':00–' + pad2((i + 1) % 24) + ':00',
        planStartMs: start,
        planEndMs: end,
        plannedMin: 60,
        doorplate: doorplateOf(i),
        groupIds: ['G1', 'G2']
      });
    }
    return shifts;
  }

  function buildEvents(shifts, dayStartMs) {
    const doorPunches = [];
    const stagePunches = [];
    const handoverSigns = [];

    for (const s of shifts) {
      const i = s.index;
      const nn = pad2(i + 1);

      // 门牌打卡：班次开始后 2 秒，门牌键与班次一一对应
      doorPunches.push({
        id: 'DP-' + nn,
        kind: 'door',
        doorplate: s.doorplate,
        t: s.planStartMs + 2000,
        reader: '门牌打卡器 ' + s.doorplate
      });

      // 两组上台打卡（开始后 45s / 75s）
      stagePunches.push({
        id: 'SP-' + s.id + '-G1-enter', kind: 'enter', groupId: 'G1', groupName: GROUPS[0].name,
        t: s.planStartMs + 45000
      });
      stagePunches.push({
        id: 'SP-' + s.id + '-G2-enter', kind: 'enter', groupId: 'G2', groupName: GROUPS[1].name,
        t: s.planStartMs + 75000
      });

      // 退场打卡：默认班末前 40s / 20s；S04 两组都在开始后第 45 分钟实际退场
      if (i === ACTUAL_EXIT_SHIFT_INDEX) {
        const exitAt = s.planStartMs + ACTUAL_EXIT_AT_MIN * MS_PER_MINUTE;
        stagePunches.push({
          id: 'SP-' + s.id + '-G1-exit', kind: 'exit', groupId: 'G1', groupName: GROUPS[0].name,
          t: exitAt
        });
        stagePunches.push({
          id: 'SP-' + s.id + '-G2-exit', kind: 'exit', groupId: 'G2', groupName: GROUPS[1].name,
          t: exitAt
        });
      } else {
        stagePunches.push({
          id: 'SP-' + s.id + '-G1-exit', kind: 'exit', groupId: 'G1', groupName: GROUPS[0].name,
          t: s.planEndMs - 40000
        });
        stagePunches.push({
          id: 'SP-' + s.id + '-G2-exit', kind: 'exit', groupId: 'G2', groupName: GROUPS[1].name,
          t: s.planEndMs - 20000
        });
      }

      // 交班签：S16 缺失（等待补签）
      if (i === MISSING_SIGN_SHIFT_INDEX) continue;

      let signT = s.planEndMs + 500; // 正常：班末后 0.5s
      let note = null;
      if (i === LATE_SIGN_SHIFT_INDEX) {
        signT = s.planEndMs + LATE_SIGN_LATE_MS; // 刻意迟到 3 秒
        note = '交接签设备时钟偏慢，迟到 3 秒到达';
      } else if (i === ACTUAL_EXIT_SHIFT_INDEX) {
        signT = s.planStartMs + ACTUAL_EXIT_AT_MIN * MS_PER_MINUTE + 30000;
      }
      handoverSigns.push({
        id: 'HS-' + nn,
        kind: 'handover',
        t: signT,
        signer: '当班班长·' + LEADERS[i % LEADERS.length],
        note
      });
    }

    // 时间未知的门牌打卡：旧打卡器时间模块故障，t=null
    doorPunches.push({
      id: UNKNOWN_TIME_DOOR_ID,
      kind: 'door',
      doorplate: 'MP-??',
      t: null,
      timeUnknown: true,
      reader: '旧门牌打卡器（时间模块故障）',
      note: '打卡记录缺少时间戳'
    });

    return { doorPunches, stagePunches, handoverSigns, unresolved: [] };
  }

  function buildPauseFact(shifts) {
    const s = shifts[PAUSE_SHIFT_INDEX];
    const startMs = s.planStartMs + PAUSE_START_OFFSET_MS;
    return {
      id: 'TP-' + s.id,
      trackId: 2,
      shiftId: s.id,
      startMs,
      endMs: startMs + PAUSE_DURATION_MS,
      reason: 'transmission-pause',
      partialRecordBytes: PAUSE_PARTIAL_BYTES,
      recordSize: 16,
      recovered: true
    };
  }

  /**
   * 直接写一条合法 DTRTAPE1 双轨日带（无 PAD），返回 { bytes, counts }。
   * 时间戳为“复核日 00:00 起的微秒”。TRK2 在 S12 暂停窗处制造 4 分钟空洞。
   */
  function buildDayTapeBytes(opts = {}) {
    const n1 = opts.track1Count || SMALL_TRACK1_COUNT;
    const n2 = opts.track2Count || SMALL_TRACK2_COUNT;
    const seed = opts.seed || DATA_SEED;

    const HEADER_SIZE = 32;
    const TRACK_HEADER_SIZE = 24;
    const SAMPLE_SIZE = 16;
    const TRACK_END_SIZE = 16;
    const TAPE_END_SIZE = 12;
    const correctSize = HEADER_SIZE
      + (TRACK_HEADER_SIZE + n1 * SAMPLE_SIZE + TRACK_END_SIZE)
      + (TRACK_HEADER_SIZE + n2 * SAMPLE_SIZE + TRACK_END_SIZE)
      + TAPE_END_SIZE;
    const bytes = new Uint8Array(correctSize);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    const MAGIC = [0x44, 0x54, 0x52, 0x54, 0x41, 0x50, 0x45, 0x31];
    bytes.set(MAGIC, 0);
    dv.setUint16(8, 1, true);
    dv.setUint16(10, HEADER_SIZE, true);
    dv.setUint16(12, 2, true);
    dv.setUint16(14, 0, true);
    dv.setUint32(16, (0xD7A1 ^ seed) >>> 0, true);
    dv.setUint32(20, seed >>> 0, true);
    dv.setUint32(24, correctSize - HEADER_SIZE, true);
    dv.setUint32(28, DTRCore.crc32(bytes, 0, 28), true);

    // TRK2 空洞参数
    const holeStartUs = PAUSE_SHIFT_INDEX * HOUR_US + PAUSE_START_OFFSET_MS * 1000;
    const holeLenUs = PAUSE_DURATION_MS * 1000;
    const holeIndex = Math.floor((holeStartUs * n2) / DAY_US);

    let off = HEADER_SIZE;
    const trackRanges = [];

    // ---- TRK1：空载/台位状态通道（S08 全 0 = 确认空台）----
    const t1SectionStart = off;
    dv.setUint32(off, DTRCore.constants.TAG.TRK1, true); off += 4;
    dv.setUint16(off, 1, true); off += 2;
    dv.setUint16(off, 1, true); off += 2; // kind=状态通道
    dv.setUint32(off, n1 >>> 0, true); off += 4;
    dv.setUint16(off, SAMPLE_SIZE, true); off += 2;
    dv.setUint16(off, 1, true); off += 2; // trackFlags CRC
    dv.setUint32(off, n1 * SAMPLE_SIZE + TRACK_END_SIZE, true); off += 4;
    dv.setUint32(off, 0, true); off += 4;
    const t1RecordsStart = off;
    let t1Crc = 0xffffffff;
    for (let i = 0; i < n1; i++) {
      const tUs = Math.round((i * DAY_US) / n1);
      let v;
      if (tUs >= EMPTY_STAGE_SHIFT_INDEX * HOUR_US && tUs < (EMPTY_STAGE_SHIFT_INDEX + 1) * HOUR_US) {
        v = 0; // 确认空台：整班状态为 0
      } else {
        v = 1 + 0.02 * Math.sin(i * 0.031 + seed * 0.001);
      }
      dv.setBigUint64(off, BigInt(tUs), true);
      dv.setFloat64(off + 8, v, true);
      t1Crc = DTRCore.crc32Update(t1Crc, bytes, off, off + SAMPLE_SIZE);
      off += SAMPLE_SIZE;
    }
    const t1RecordsEnd = off;
    dv.setUint32(off, DTRCore.constants.TAG.END, true); off += 4;
    dv.setUint32(off, n1 >>> 0, true); off += 4;
    dv.setUint32(off, DTRCore.crc32Final(t1Crc), true); off += 4;
    dv.setUint32(off, 0, true); off += 4;
    trackRanges.push({ id: 1, sectionStart: t1SectionStart, sectionEnd: off, recordsStart: t1RecordsStart, recordsEnd: t1RecordsEnd });

    // ---- TRK2：采样读数通道（S12 植入传输暂停空洞）----
    const t2SectionStart = off;
    dv.setUint32(off, DTRCore.constants.TAG.TRK2, true); off += 4;
    dv.setUint16(off, 2, true); off += 2;
    dv.setUint16(off, 2, true); off += 2; // kind=波形采样
    dv.setUint32(off, n2 >>> 0, true); off += 4;
    dv.setUint16(off, SAMPLE_SIZE, true); off += 2;
    dv.setUint16(off, 1, true); off += 2;
    dv.setUint32(off, n2 * SAMPLE_SIZE + TRACK_END_SIZE, true); off += 4;
    dv.setUint32(off, 0, true); off += 4;
    const t2RecordsStart = off;
    let t2Crc = 0xffffffff;
    for (let i = 0; i < n2; i++) {
      const tNominal = Math.round((i * DAY_US) / n2);
      // 名义时刻落在暂停起点之后的样点整体后移一个暂停时长，
      // 于是 [holeStart, holeStart+holeLen] 内没有任何样点（时间戳断层）。
      const tUs = tNominal > holeStartUs ? tNominal + holeLenUs : tNominal;
      const v = 2.6
        + 0.9 * Math.sin(i * 0.0009 + (seed % 97) * 0.13)
        + 0.25 * Math.sin(i * 0.000031 + 0.7);
      dv.setBigUint64(off, BigInt(tUs), true);
      dv.setFloat64(off + 8, Number(v.toFixed(9)), true);
      t2Crc = DTRCore.crc32Update(t2Crc, bytes, off, off + SAMPLE_SIZE);
      off += SAMPLE_SIZE;
    }
    const t2RecordsEnd = off;
    dv.setUint32(off, DTRCore.constants.TAG.END, true); off += 4;
    dv.setUint32(off, n2 >>> 0, true); off += 4;
    dv.setUint32(off, DTRCore.crc32Final(t2Crc), true); off += 4;
    dv.setUint32(off, 0, true); off += 4;
    trackRanges.push({ id: 2, sectionStart: t2SectionStart, sectionEnd: off, recordsStart: t2RecordsStart, recordsEnd: t2RecordsEnd });

    // ---- 容器结束 TEND：payload CRC 覆盖容器头之后到 TEND 之前（两轨段连续）----
    const tapeEndStart = off;
    dv.setUint32(off, DTRCore.constants.TAG.TEND, true); off += 4;
    dv.setUint32(off, DTRCore.crc32(bytes, HEADER_SIZE, tapeEndStart), true); off += 4;
    dv.setUint32(off, 2, true); off += 4;

    if (off !== correctSize) throw new Error('日带长度计算错误: ' + off + ' !== ' + correctSize);
    return { bytes, counts: { track1: n1, track2: n2, total: n1 + n2 }, holeIndex, holeStartUs, holeLenUs };
  }

  /**
   * 构建复核日数据集。
   * opts: { date?, sampleCount?（3000000 → 规模档 600k+2.4M）, scale?:bool,
   *         track1Count?, track2Count? }
   */
  function buildCrewDay(opts = {}) {
    const date = opts.date || DEFAULT_DATE;
    const dayStartMs = CrewReview.dateToDayStartMs(date);
    const shifts = buildShifts(date, dayStartMs);
    const events = buildEvents(shifts, dayStartMs);
    const pause = buildPauseFact(shifts);

    let n1 = SMALL_TRACK1_COUNT;
    let n2 = SMALL_TRACK2_COUNT;
    if (opts.track1Count != null || opts.track2Count != null) {
      n1 = opts.track1Count || 0;
      n2 = opts.track2Count || 0;
    } else if (opts.scale || opts.sampleCount === SAMPLE_TARGET || opts.sampleCount === '3000000') {
      n1 = SCALE_TRACK1_COUNT;
      n2 = SCALE_TRACK2_COUNT;
    } else if (opts.sampleCount) {
      const total = Math.max(2, Number(opts.sampleCount) | 0);
      n1 = Math.round(total * 0.2);
      n2 = total - n1;
    }

    const tape = buildDayTapeBytes({ track1Count: n1, track2Count: n2, seed: DATA_SEED });

    return {
      format: 'CREW-REVIEW-DAY/1',
      date,
      dayStartMs,
      dayEndMs: dayStartMs + SHIFT_COUNT * SHIFT_MS,
      timezone: 'UTC+8',
      seed: DATA_SEED,
      groups: GROUPS,
      shifts,
      events,
      dualTrack: {
        format: 'DTRTAPE1',
        bytes: tape.bytes,
        counts: tape.counts,
        pauses: [pause],
        emptyWindows: [{
          shiftId: shiftIdOf(EMPTY_STAGE_SHIFT_INDEX), trackId: 1,
          startMs: shifts[EMPTY_STAGE_SHIFT_INDEX].planStartMs,
          endMs: shifts[EMPTY_STAGE_SHIFT_INDEX].planEndMs,
          reason: 'status-zero-confirmed'
        }],
        hole: { trackId: 2, index: tape.holeIndex, startUs: tape.holeStartUs, lengthUs: tape.holeLenUs }
      },
      planted: {
        lateHandover: { shiftId: shiftIdOf(LATE_SIGN_SHIFT_INDEX), signId: 'HS-' + pad2(LATE_SIGN_SHIFT_INDEX + 1), lateMs: LATE_SIGN_LATE_MS },
        actualExit: { shiftId: shiftIdOf(ACTUAL_EXIT_SHIFT_INDEX), atMin: ACTUAL_EXIT_AT_MIN },
        emptyStage: { shiftId: shiftIdOf(EMPTY_STAGE_SHIFT_INDEX) },
        transmissionPause: { shiftId: shiftIdOf(PAUSE_SHIFT_INDEX), startOffsetMs: PAUSE_START_OFFSET_MS, durationMs: PAUSE_DURATION_MS, partialBytes: PAUSE_PARTIAL_BYTES },
        missingHandover: { shiftId: shiftIdOf(MISSING_SIGN_SHIFT_INDEX) },
        unknownTimeEventId: UNKNOWN_TIME_DOOR_ID,
        doorCount: SHIFT_COUNT
      },
      meta: {
        shiftCount: SHIFT_COUNT,
        sampleTotal: tape.counts.total,
        scale: tape.counts.total >= SAMPLE_TARGET
      }
    };
  }

  let defaultCached = null;
  function buildDefaultCrewDay() {
    if (!defaultCached) defaultCached = buildCrewDay({});
    return defaultCached;
  }

  /** JSON 安全视图（HTTP / 调试用）：剥离二进制字节。 */
  function datasetView(ds) {
    return {
      format: ds.format, date: ds.date, dayStartMs: ds.dayStartMs, dayEndMs: ds.dayEndMs,
      timezone: ds.timezone, seed: ds.seed, groups: ds.groups, shifts: ds.shifts,
      events: ds.events, planted: ds.planted, meta: ds.meta,
      dualTrack: {
        format: ds.dualTrack.format,
        bytes: ds.dualTrack.bytes ? { kind: 'DTRTAPE1', length: ds.dualTrack.bytes.length } : null,
        counts: ds.dualTrack.counts, pauses: ds.dualTrack.pauses,
        emptyWindows: ds.dualTrack.emptyWindows, hole: ds.dualTrack.hole
      }
    };
  }

  return {
    constants: {
      DATA_SEED, LATE_SIGN_SHIFT_INDEX, LATE_SIGN_LATE_MS,
      ACTUAL_EXIT_SHIFT_INDEX, ACTUAL_EXIT_AT_MIN, EMPTY_STAGE_SHIFT_INDEX,
      PAUSE_SHIFT_INDEX, PAUSE_START_OFFSET_MS, PAUSE_DURATION_MS, PAUSE_PARTIAL_BYTES,
      MISSING_SIGN_SHIFT_INDEX, UNKNOWN_TIME_DOOR_ID,
      SCALE_TRACK1_COUNT, SCALE_TRACK2_COUNT, SAMPLE_TARGET,
      SMALL_TRACK1_COUNT, SMALL_TRACK2_COUNT, GROUPS, LEADERS
    },
    GROUPS,
    shiftIdOf,
    doorplateOf,
    buildCrewDay,
    buildDefaultCrewDay,
    buildDayTapeBytes,
    datasetView
  };
});
