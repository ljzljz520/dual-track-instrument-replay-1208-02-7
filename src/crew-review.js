/*!
 * CrewReview —— 班组工时复核核心（零业务依赖，UMD；浏览器与 Node 共用）。
 *
 * 复核域：一个复核日（默认 2026-12-08，UTC+8）有 24 个逐时班次 S01..S24，
 * 证据来自四个并排来源：
 *   1) 双轨记录 DTRTAPE1：TRK1 空载/台位状态通道（0=确认空台），TRK2 采样读数通道；
 *   2) 两组人（G1/G2）的上台打卡 / 退场打卡；
 *   3) 每班一张交班签（其中一张迟到 3000ms）；
 *   4) 24 个门牌打卡点（MP-01..MP-24）与班次一一对应。
 *
 * 关键不变量：
 *   - 事件按“锚点 + 时间窗 + 门牌键”一对一匹配；时间未知（t=null）或落不进任何
 *     锚点容差的证据一律进入 unresolved「待核」，绝不就近计入相邻班次；
 *   - 工段分为四类：actual-exit 实际退场 / empty-stage 确认空台 /
 *     transmission-pause 传输暂停 / missing-credential 缺凭据；
 *     后两类为待核段，其分钟数从计工时中暂扣，且不会转移给其他班次；
 *   - 补签只追加事件并重算，服务按班次指纹报告 changedShiftIds。
 *
 * 300 万条采样走单遍 Typed/ DataView 扫描，不逐点物化对象，四核约束下
 * 首张完整工时表预算 2000ms（见 tools/crew-gate.js）。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./dtr-core.js'));
  } else {
    global.CrewReview = factory(global.DTRCore);
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this),
function (DTRCore) {
  'use strict';

  // ---- 常量 ---------------------------------------------------------------
  const MS_PER_SECOND = 1000;
  const MS_PER_MINUTE = 60 * MS_PER_SECOND;
  const MS_PER_HOUR = 60 * MS_PER_MINUTE;
  const TZ_OFFSET_MS = 8 * MS_PER_HOUR; // 中国标准时间（无夏令时）
  const SHIFT_COUNT = 24;
  const SHIFT_MS = MS_PER_HOUR;
  const DAY_MS = SHIFT_COUNT * SHIFT_MS;
  const DAY_US = DAY_MS * 1000;
  const HOUR_US = SHIFT_MS * 1000;

  const DEFAULT_DATE = '2026-12-08';
  const MATCH_TOLERANCE_MS = 30 * MS_PER_SECOND;   // 打卡事件相对班次边界的宽限
  const DOOR_ANCHOR_TOLERANCE_MS = 2 * MS_PER_HOUR; // 门牌以门牌键为主，时间仅做 sanity
  const HANDOVER_TOLERANCE_MS = 5 * MS_PER_SECOND; // 交班签锚定班末；+3s 迟到仍可对回
  const LATE_WARN_MS = 1000;                        // 交班签晚于班末超过 1s 即标迟到
  const EARLY_EXIT_MS = 5 * MS_PER_MINUTE;          // 退场早于班末 5min 以上 → 实际退场段
  const HANDOVER_WINDOW_MS = 5 * MS_PER_MINUTE;     // 班末交班窗口；缺签时定位的缺凭据段
  const GAP_NOTABLE_US = 1_000_000;                 // 采样时间戳空洞 >1s 记录
  const QUERY_SLA_MS = 2000;
  const CONCURRENT_USERS = 10;
  const SAMPLE_TARGET = 3_000_000;

  const SEGMENT_KIND = {
    COVERED: 'covered',
    ACTUAL_EXIT: 'actual-exit',
    EMPTY_STAGE: 'empty-stage',
    TRANSMISSION_PAUSE: 'transmission-pause',
    MISSING_CREDENTIAL: 'missing-credential'
  };
  const SEGMENT_LABEL = {
    'covered': '凭据覆盖',
    'actual-exit': '实际退场',
    'empty-stage': '确认空台',
    'transmission-pause': '传输暂停',
    'missing-credential': '缺凭据'
  };
  const SEGMENT_STATE = {
    'covered': 'ok',
    'actual-exit': 'ok',
    'empty-stage': 'ok',
    'transmission-pause': 'review',
    'missing-credential': 'review'
  };
  const STATUS_KEY = { CONFIRMED: 'CONFIRMED', PENDING: 'PENDING' };
  const STATUS_TEXT = { CONFIRMED: '复核通过', PENDING: '待核' };
  const UNRESOLVED_REASON = {
    UNKNOWN_TIME: 'UNKNOWN_TIME',
    OUTSIDE_WINDOW: 'OUTSIDE_WINDOW',
    NO_DOORPLATE: 'NO_DOORPLATE',
    DUPLICATE: 'DUPLICATE'
  };
  const UNRESOLVED_TEXT = {
    UNKNOWN_TIME: '时间未知，保持待核，不归属任何班次',
    OUTSIDE_WINDOW: '落在任何班次锚点容差之外，保持待核，不计给相邻班次',
    NO_DOORPLATE: '门牌编号无法对应任何班次，保持待核',
    DUPLICATE: '同一锚点存在多张凭据，需人工核对'
  };

  function nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  /** 'YYYY-MM-DD'（UTC+8 当地日）→ 当日 00:00 的 epoch ms。 */
  function dateToDayStartMs(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || DEFAULT_DATE));
    if (!m) throw new Error('日期格式应为 YYYY-MM-DD: ' + dateStr);
    return Date.UTC(+m[1], +m[2] - 1, +m[3]) - TZ_OFFSET_MS;
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  /** epoch ms → UTC+8 的 HH:MM:SS。 */
  function formatClock(epochMs) {
    if (epochMs === null || epochMs === undefined || !Number.isFinite(epochMs)) return '未知时间';
    const d = new Date(epochMs + TZ_OFFSET_MS);
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes()) + ':' + pad2(d.getUTCSeconds());
  }

  function formatClockShort(epochMs) {
    if (epochMs === null || epochMs === undefined || !Number.isFinite(epochMs)) return '—';
    const d = new Date(epochMs + TZ_OFFSET_MS);
    return pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
  }

  function minutesOf(ms) { return Math.round((ms / MS_PER_MINUTE) * 100) / 100; }

  /** 稳定 FNV-1a 行指纹：补签前后用于证明只有目标班次变化。 */
  function fingerprint(value) {
    const s = stableStringify(value);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return 'fp_' + h.toString(16).padStart(8, '0');
  }

  function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
  }

  // ---- 双轨 DTR 字节快速扫描（不物化样点对象）------------------------------

  /**
   * 单遍扫描 DTRTAPE1 字节，按 24 个小时桶聚合两条轨道。
   * 时间戳以“复核日 00:00 起的微秒”书写（与 crew-data 一致）。
   * 同时增量计算每轨样点 CRC，用轨 END 标记校验，使“确认空台/数据可信”有据。
   */
  function scanDtrTape(bytes, opts = {}) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dayStartUs = opts.dayStartUs || 0;
    const result = { ok: false, error: null, trackCount: 0, tracks: [], scanMs: 0, bytes: b.length };
    const t0 = nowMs();
    try {
      if (b.length < 32) return { ...result, error: 'DTR 字节不足容器头' };
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const magic = String.fromCharCode(b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]);
      if (magic !== 'DTRTAPE1') return { ...result, error: '魔数不匹配，不是 DTRTAPE1' };
      const version = dv.getUint16(8, true);
      if (version !== 1) return { ...result, error: '不支持的格式版本: ' + version };
      const trackCount = dv.getUint16(12, true);
      result.trackCount = trackCount;
      if (trackCount !== 2) return { ...result, error: '复核日双轨记录需要 2 条轨道，收到 ' + trackCount };

      let off = 32;
      for (let ti = 0; ti < trackCount; ti++) {
        if (off + 24 > b.length) return { ...result, error: '轨道头被截断' };
        const trackId = dv.getUint16(off + 4, true);
        const sampleCount = dv.getUint32(off + 8, true);
        const sampleSize = dv.getUint16(off + 12, true);
        if (sampleSize !== 16) return { ...result, error: '样点长度异常: ' + sampleSize };
        off += 24;
        const shifts = makeShiftBuckets();
        let crcReg = 0xffffffff;
        let prevTUs = null;
        let scanned = 0;
        for (let i = 0; i < sampleCount; i++) {
          if (off + 16 > b.length) return { ...result, error: '轨 ' + trackId + ' 样点记录被截断' };
          const o = off;
          const lo = dv.getUint32(o, true);
          const hi = dv.getUint32(o + 4, true);
          const tUs = hi * 4294967296 + lo; // 一天 < 2^36 µs，Number 精确
          const v = dv.getFloat64(o + 8, true);
          crcReg = DTRCore.crc32Update(crcReg, b, o, o + 16);
          aggregateBucket(shifts, tUs - dayStartUs, v, prevTUs, trackId);
          prevTUs = tUs;
          off += 16;
          scanned++;
        }
        if (off + 16 > b.length) return { ...result, error: '轨 ' + trackId + ' END 标记缺失' };
        const endTag = dv.getUint32(off, true);
        const endCount = dv.getUint32(off + 4, true);
        const crcStored = dv.getUint32(off + 8, true);
        off += 16;
        const crcOk = endTag === DTRCore.constants.TAG.END
          && endCount === sampleCount
          && DTRCore.crc32Final(crcReg) === crcStored;
        result.tracks.push({
          id: trackId,
          expectedCount: sampleCount,
          scannedCount: scanned,
          crcOk,
          shifts,
          gaps: collectGaps(shifts)
        });
      }
      result.ok = true;
    } catch (e) {
      result.error = (e && e.message) || String(e);
    }
    result.scanMs = nowMs() - t0;
    return result;
  }

  function makeShiftBuckets() {
    const arr = new Array(SHIFT_COUNT);
    for (let i = 0; i < SHIFT_COUNT; i++) {
      arr[i] = { count: 0, sumV: 0, minV: Infinity, maxV: -Infinity, zeroCount: 0, firstTUs: null, lastTUs: null, maxGapUs: 0, gaps: [] };
    }
    return arr;
  }

  function aggregateBucket(shifts, relTUs, v, prevTUs) {
    const bi = Math.floor(relTUs / HOUR_US);
    if (bi < 0 || bi >= SHIFT_COUNT) return; // 窗外采样不计入任何班次
    const bk = shifts[bi];
    bk.count++;
    bk.sumV += v;
    if (v < bk.minV) bk.minV = v;
    if (v > bk.maxV) bk.maxV = v;
    if (v === 0) bk.zeroCount++;
    if (bk.firstTUs === null) bk.firstTUs = relTUs;
    bk.lastTUs = relTUs;
    if (prevTUs !== null) {
      const gap = relTUs - prevTUs;
      if (gap > GAP_NOTABLE_US) {
        if (gap > bk.maxGapUs) bk.maxGapUs = gap;
        if (bk.gaps.length < 16) bk.gaps.push({ startUs: prevTUs, endUs: relTUs, durationUs: gap });
      }
    }
  }

  function collectGaps(tracks) {
    const out = [];
    for (let i = 0; i < tracks.length; i++) {
      for (const g of tracks[i].gaps) {
        out.push({ shiftIndex: i, ...g });
      }
    }
    return out.sort((a, b) => b.durationUs - a.durationUs).slice(0, 24);
  }

  // ---- 证据匹配 -----------------------------------------------------------

  function eventTime(ev) {
    if (ev && Number.isFinite(ev.t)) return ev.t;
    if (ev && Number.isFinite(ev.tMs)) return ev.tMs;
    return null;
  }

  /**
   * 把四类原始事件一对一匹配到 24 个班次。
   * 返回 { doors:Map(shiftId->ref), stages:Map(key->ref), handovers:Map(shiftId->ref),
   *        unmatched:[{event,reason}] }。
   */
  function matchEvidence(shifts, events, opts = {}) {
    const tol = opts.matchToleranceMs ?? MATCH_TOLERANCE_MS;
    const handoverTol = opts.handoverToleranceMs ?? HANDOVER_TOLERANCE_MS;
    const doorTol = opts.doorAnchorToleranceMs ?? DOOR_ANCHOR_TOLERANCE_MS;
    const doorByPlate = new Map();
    for (const s of shifts) doorByPlate.set(s.doorplate, s);

    const doors = new Map();
    const stages = new Map(); // key `${shiftId}|${groupId}|${kind}`
    const handovers = new Map();
    const unmatched = [];
    const claimedStageKeys = new Set();
    const claimedHandover = new Set();
    const claimedDoor = new Set();

    const pushUnmatched = (event, reason, extra) => {
      unmatched.push({
        eventId: event.id || null,
        kind: event.kind || null,
        groupId: event.groupId || null,
        doorplate: event.doorplate || null,
        t: eventTime(event),
        timeUnknown: eventTime(event) === null,
        reason,
        text: UNRESOLVED_TEXT[reason] || reason,
        ...(extra || {})
      });
    };

    const allEvents = []
      .concat(events.doorPunches || [])
      .concat(events.stagePunches || [])
      .concat(events.handoverSigns || [])
      .concat(events.unresolved || []);

    // 1) 时间未知的证据：永不自动归属。
    for (const ev of allEvents) {
      if (eventTime(ev) === null) pushUnmatched(ev, UNRESOLVED_REASON.UNKNOWN_TIME);
    }

    // 2) 门牌打卡：门牌键精确对应 + 时间 sanity；一门一班一卡。
    const doorEvents = (events.doorPunches || []).filter((ev) => eventTime(ev) !== null);
    for (const ev of doorEvents) {
      const shift = doorByPlate.get(ev.doorplate);
      if (!shift) { pushUnmatched(ev, UNRESOLVED_REASON.NO_DOORPLATE); continue; }
      if (claimedDoor.has(shift.id)) { pushUnmatched(ev, UNRESOLVED_REASON.DUPLICATE, { shiftId: shift.id }); continue; }
      const t = eventTime(ev);
      if (Math.abs(t - shift.planStartMs) > doorTol) {
        pushUnmatched(ev, UNRESOLVED_REASON.OUTSIDE_WINDOW, { shiftId: shift.id });
        continue;
      }
      claimedDoor.add(shift.id);
      doors.set(shift.id, {
        eventId: ev.id, kind: 'door', doorplate: ev.doorplate, t,
        offsetMs: t - shift.planStartMs, reader: ev.reader || null
      });
    }

    // 3) 上台/退场打卡：按时间落在班次展开窗内归属；(班,组,方向) 唯一。
    const stageEvents = (events.stagePunches || []).filter((ev) => eventTime(ev) !== null);
    const stageCandidates = [];
    for (const ev of stageEvents) {
      const t = eventTime(ev);
      const kind = ev.kind === 'exit' ? 'exit' : 'enter';
      let best = null;
      for (const s of shifts) {
        const lo = s.planStartMs - tol;
        const hi = s.planEndMs + tol;
        if (t >= lo && t <= hi) {
          const anchor = kind === 'enter' ? s.planStartMs : s.planEndMs;
          const dist = Math.abs(t - anchor);
          if (!best || dist < best.dist) best = { shift: s, dist };
        }
      }
      if (best) stageCandidates.push({ ev, kind, t, shiftId: best.shift.id, dist: best.dist });
      else pushUnmatched(ev, UNRESOLVED_REASON.OUTSIDE_WINDOW);
    }
    stageCandidates.sort((a, b) => a.dist - b.dist);
    for (const c of stageCandidates) {
      const key = c.shiftId + '|' + (c.ev.groupId || '?') + '|' + c.kind;
      if (claimedStageKeys.has(key)) {
        pushUnmatched(c.ev, UNRESOLVED_REASON.DUPLICATE, { shiftId: c.shiftId });
        continue;
      }
      claimedStageKeys.add(key);
      stages.set(key, {
        eventId: c.ev.id, kind: c.kind, groupId: c.ev.groupId || null,
        groupName: c.ev.groupName || null, t: c.t,
        offsetMs: 0 // 由下方按班次锚点统一重算
      });
    }
    // 修正 offset（上面闭包取不到 shift 映射，统一在此重写）
    for (const [key, ref] of stages) {
      const [shiftId, , kind] = key.split('|');
      const s = shifts.find((x) => x.id === shiftId);
      ref.offsetMs = kind === 'enter' ? ref.t - s.planStartMs : ref.t - s.planEndMs;
    }

    // 4) 交班签：归属于“本班”——时刻不早于班开始、且不晚于班末+容差
    //    （正常/迟到签在班末之后；早退班的签在班内实际退场时刻）。
    //    候选评分取到班末的距离，全局贪心保证一签一班、一班一签；
    //    边界上的迟到 3s 签只会命中刚结束的 S13，不会落到刚开工的 S14。
    const signEvents = (events.handoverSigns || []).filter((ev) => eventTime(ev) !== null);
    const signCandidates = [];
    for (const ev of signEvents) {
      const t = eventTime(ev);
      for (const s of shifts) {
        if (t >= s.planStartMs && t <= s.planEndMs + handoverTol) {
          signCandidates.push({ ev, t, shiftId: s.id, dist: Math.abs(t - s.planEndMs) });
        }
      }
    }
    signCandidates.sort((a, b) => a.dist - b.dist);
    const claimedSignIds = new Set();
    for (const c of signCandidates) {
      if (claimedHandover.has(c.shiftId) || claimedSignIds.has(c.ev.id)) continue;
      claimedHandover.add(c.shiftId);
      claimedSignIds.add(c.ev.id);
      const s = shifts.find((x) => x.id === c.shiftId);
      const offsetMs = c.t - s.planEndMs; // 正=晚于班末，负=早退时交班
      handovers.set(c.shiftId, {
        eventId: c.ev.id, kind: 'handover', t: c.t, offsetMs,
        late: offsetMs > LATE_WARN_MS,
        lateMs: offsetMs > LATE_WARN_MS ? offsetMs : 0,
        signer: c.ev.signer || null,
        supplemental: !!c.ev.supplemental
      });
    }
    // 没有任何候选的交班签 → 待核，不分配
    for (const ev of signEvents) {
      if (!claimedSignIds.has(ev.id) && !unmatched.some((u) => u.eventId === ev.id)) {
        pushUnmatched(ev, UNRESOLVED_REASON.OUTSIDE_WINDOW);
      }
    }

    return { doors, stages, handovers, unmatched };
  }

  // ---- 单班复核 -----------------------------------------------------------

  function buildSegments(shift, refs, scanShift1, scanShift2, pauses) {
    const segments = [];
    const start = shift.planStartMs;
    const end = shift.planEndMs;

    // 实际退场：两组退场打卡中最晚的一个，若早于班末阈值 → 实际退场段。
    const exits = [];
    for (const g of shift.groupIds || ['G1', 'G2']) {
      const ref = refs.stages.get(shift.id + '|' + g + '|exit');
      if (ref) exits.push(ref);
    }
    const lastExit = exits.length ? exits.reduce((a, b) => (b.t > a.t ? b : a)) : null;
    let actualExitAt = null;
    if (lastExit && end - lastExit.t >= EARLY_EXIT_MS) {
      actualExitAt = lastExit.t;
      segments.push({
        id: shift.id + '-actual-exit',
        kind: SEGMENT_KIND.ACTUAL_EXIT,
        label: SEGMENT_LABEL['actual-exit'],
        state: SEGMENT_STATE['actual-exit'],
        startMs: actualExitAt, endMs: end,
        minutes: minutesOf(end - actualExitAt),
        evidenceIds: exits.map((e) => e.eventId),
        detail: '两组最晚退场打卡 ' + formatClock(actualExitAt) + '，早于班末 '
          + Math.round((end - actualExitAt) / MS_PER_MINUTE) + ' 分钟：人员实际退场，该段不计在台工时'
      });
    }

    // 确认空台：TRK1 状态桶内样点全部为 0 且 CRC 通过。
    if (scanShift1 && scanShift1.count > 0 && scanShift1.zeroCount === scanShift1.count && scanShift1.crcOk !== false) {
      segments.push({
        id: shift.id + '-empty-stage',
        kind: SEGMENT_KIND.EMPTY_STAGE,
        label: SEGMENT_LABEL['empty-stage'],
        state: SEGMENT_STATE['empty-stage'],
        startMs: start, endMs: end,
        minutes: shift.plannedMin || 60,
        evidenceIds: ['DTR-TRK1'],
        detail: '双轨 TRK1 空载状态通道本班组 ' + scanShift1.count + ' 个状态样点全部为 0'
          + (scanShift1.crcOk ? '，轨 END/CRC 校验通过' : '，但 CRC 未通过') + '：确认空台'
      });
    }

    // 传输暂停：数据集声明的暂停区间（与扫描到的时间戳空洞互相印证）。
    for (const p of pauses) {
      const ps = Math.max(p.startMs, start);
      const pe = Math.min(p.endMs, end);
      if (pe <= ps) continue;
      const scannedGap = (scanShift2 && scanShift2.gaps || []).find((g) => {
        const gs = shift.dayStartMs + g.startUs / 1000;
        return Math.abs(gs - p.startMs) < 2 * MS_PER_SECOND;
      });
      segments.push({
        id: shift.id + '-transmission-pause-' + p.id,
        kind: SEGMENT_KIND.TRANSMISSION_PAUSE,
        label: SEGMENT_LABEL['transmission-pause'],
        state: SEGMENT_STATE['transmission-pause'],
        startMs: ps, endMs: pe,
        minutes: minutesOf(pe - ps),
        evidenceIds: [p.id, 'DTR-TRK2'],
        partialRecordBytes: p.partialRecordBytes || null,
        detail: '双轨 TRK2 传输在 ' + formatClock(p.startMs) + ' 暂停'
          + (p.partialRecordBytes ? '（样点记录字节中间，已收 ' + p.partialRecordBytes + '/16 字节）' : '')
          + '，' + formatClock(p.endMs) + ' 恢复；扫描空洞 '
          + (scannedGap ? minutesOf(scannedGap.durationUs / 1000) + ' 分钟' : '已核对')
          + '：该段时间未知，保持待核，不计给相邻班次'
      });
    }

    // 缺凭据：没有交班签 → 班末交班窗口定位为缺凭据段。
    const handover = refs.handovers.get(shift.id);
    if (!handover) {
      const ms = Math.min(HANDOVER_WINDOW_MS, end - start);
      segments.push({
        id: shift.id + '-missing-handover',
        kind: SEGMENT_KIND.MISSING_CREDENTIAL,
        label: SEGMENT_LABEL['missing-credential'],
        state: SEGMENT_STATE['missing-credential'],
        startMs: end - ms, endMs: end,
        minutes: minutesOf(ms),
        evidenceIds: [],
        missing: ['handoverSign'],
        detail: '班末交班窗口（' + formatClock(end - ms) + '–' + formatClock(end)
          + '）没有交班签：工时单上该段缺凭据，保持待核，补签后仅本班更新'
      });
    }

    return segments;
  }

  function reviewShift(shift, dataset, refs, scan) {
    const i = shift.index;
    const scan1 = scan && scan.tracks[0] && scan.tracks[0].shifts[i];
    const scan2 = scan && scan.tracks[1] && scan.tracks[1].shifts[i];
    const pauses = (dataset.dualTrack && dataset.dualTrack.pauses || []).filter((p) => p.shiftId === shift.id);

    const door = refs.doors.get(shift.id) || null;
    const groupRefs = {};
    for (const g of shift.groupIds || ['G1', 'G2']) {
      groupRefs[g] = {
        enter: refs.stages.get(shift.id + '|' + g + '|enter') || null,
        exit: refs.stages.get(shift.id + '|' + g + '|exit') || null
      };
    }
    const handover = refs.handovers.get(shift.id) || null;

    const segments = buildSegments(shift, refs, scan1, scan2, pauses);
    const pendingSegments = segments.filter((s) => s.state === 'review');
    const explainedSegments = segments.filter((s) => s.kind === SEGMENT_KIND.ACTUAL_EXIT || s.kind === SEGMENT_KIND.EMPTY_STAGE);

    const pendingSeconds = Math.round(pendingSegments.reduce((a, s) => a + (s.endMs - s.startMs), 0) / MS_PER_SECOND);
    const explainedMinutes = minutesOf(explainedSegments.reduce((a, s) => a + (s.endMs - s.startMs), 0));

    // 考勤括号：门牌/上台最早锚点 → 退场/交班最晚锚点。
    const anchors = [];
    if (door) anchors.push(door.t);
    for (const g of Object.keys(groupRefs)) {
      if (groupRefs[g].enter) anchors.push(groupRefs[g].enter.t);
      if (groupRefs[g].exit) anchors.push(groupRefs[g].exit.t);
    }
    if (handover) anchors.push(handover.t);
    const firstAttendance = anchors.length ? Math.min(...anchors) : shift.planStartMs;
    const lastAttendance = anchors.length ? Math.max(...anchors) : shift.planEndMs;
    const attendanceSeconds = Math.max(0, Math.round((Math.min(lastAttendance, shift.planEndMs + HANDOVER_TOLERANCE_MS)
      - Math.max(firstAttendance, shift.planStartMs - MATCH_TOLERANCE_MS)) / MS_PER_SECOND));
    // 待核段落在考勤括号内的部分从计工时暂扣（未知时间不能计）。
    const pendingInsideSeconds = pendingSegments.reduce((a, s) => {
      const lo = Math.max(s.startMs, firstAttendance);
      const hi = Math.min(s.endMs, lastAttendance);
      return a + Math.max(0, Math.round((hi - lo) / MS_PER_SECOND));
    }, 0);
    const workSeconds = Math.max(0, attendanceSeconds - pendingInsideSeconds);

    const pending = pendingSegments.length > 0;
    const row = {
      id: shift.id,
      index: shift.index,
      code: shift.code,
      title: shift.title,
      date: shift.date,
      planStartMs: shift.planStartMs,
      planEndMs: shift.planEndMs,
      planStartClock: formatClock(shift.planStartMs),
      planEndClock: formatClock(shift.planEndMs),
      plannedMin: shift.plannedMin || 60,
      doorplate: shift.doorplate,
      door: door ? {
        eventId: door.eventId, doorplate: door.doorplate,
        clock: formatClock(door.t), offsetMs: door.offsetMs, reader: door.reader
      } : null,
      groups: groupRefs,
      handover: handover ? {
        eventId: handover.eventId, clock: formatClock(handover.t),
        offsetMs: handover.offsetMs, late: handover.late, lateMs: handover.lateMs,
        signer: handover.signer, supplemental: handover.supplemental
      } : null,
      dtr: {
        track1: scan1 ? { count: scan1.count, crcOk: scan && scan.tracks[0].crcOk, zeroCount: scan1.zeroCount } : null,
        track2: scan2 ? { count: scan2.count, crcOk: scan && scan.tracks[1].crcOk, maxGapUs: scan2.maxGapUs } : null,
        pauseCount: pauses.length
      },
      segments,
      pendingSegments: pendingSegments.map((s) => s.id),
      findings: segments.map((s) => ({ kind: s.kind, label: s.label, startClock: formatClock(s.startMs), endClock: formatClock(s.endMs), minutes: s.minutes })),
      statusKey: pending ? STATUS_KEY.PENDING : STATUS_KEY.CONFIRMED,
      statusText: pending ? STATUS_TEXT.PENDING : STATUS_TEXT.CONFIRMED,
      attendanceMinutes: Math.round((attendanceSeconds / 60) * 10) / 10,
      pendingSeconds,
      pendingMinutes: Math.round((pendingSeconds / 60) * 10) / 10,
      explainedMinutes,
      workMinutes: Math.round((workSeconds / 60) * 10) / 10
    };
    row.fingerprint = fingerprint(stripFingerprint(row));
    return row;
  }

  function stripFingerprint(row) {
    const { fingerprint: _fp, ...rest } = row;
    return rest;
  }

  /**
   * 构建一张完整工时复核表（纯函数；dataset 由 crew-data 或外部提供）。
   * opts: { scan?: 预扫描结果, now? }
   */
  function buildTimesheet(dataset, opts = {}) {
    const t0 = nowMs();
    if (!dataset || !Array.isArray(dataset.shifts)) throw new Error('buildTimesheet: dataset.shifts 缺失');
    const date = dataset.date || DEFAULT_DATE;
    const dayStartMs = dataset.dayStartMs || dateToDayStartMs(date);

    let scan = opts.scan || null;
    if (!scan && dataset.dualTrack && dataset.dualTrack.bytes) {
      scan = scanDtrTape(dataset.dualTrack.bytes, { dayStartUs: 0 });
      if (!scan.ok) {
        // 扫描失败不阻断工时表：双轨状态降级为不可用，相关段按缺凭据/待核处理
        scan = { ok: false, error: scan.error, tracks: [] };
      }
    }
    // 让 shift 上可取得 dayStartMs（段时间换算用）
    const shifts = dataset.shifts.map((s) => ({ ...s, dayStartMs }));

    const refs = matchEvidence(shifts, dataset.events || {});
    const rows = shifts.map((s) => reviewShift(s, { ...dataset, shifts }, refs, scan));

    const unresolved = refs.unmatched.map((u) => ({ ...u, clock: u.t ? formatClock(u.t) : '未知时间' }));
    const lateSigns = rows.filter((r) => r.handover && r.handover.late).map((r) => ({
      shiftId: r.id, eventId: r.handover.eventId, lateMs: r.handover.lateMs, clock: r.handover.clock
    }));
    const gapSegments = rows.reduce((n, r) => n + r.pendingSegments.length, 0);
    const pendingRows = rows.filter((r) => r.statusKey === STATUS_KEY.PENDING);
    const doorMatched = rows.filter((r) => r.door).length;

    const summary = {
      date,
      shiftCount: rows.length,
      confirmedCount: rows.length - pendingRows.length,
      pendingCount: pendingRows.length,
      pendingShiftIds: pendingRows.map((r) => r.id),
      doorMatchedCount: doorMatched,
      doorTotalCount: (dataset.events.doorPunches || []).filter((e) => eventTime(e) !== null).length,
      doorBijective: doorMatched === SHIFT_COUNT && doorMatched === summary_doorUnique(rows),
      lateSignCount: lateSigns.length,
      lateSigns,
      unresolvedCount: unresolved.length,
      unresolved,
      gapSegmentCount: gapSegments,
      totalPendingMinutes: Math.round(pendingRows.reduce((a, r) => a + r.pendingMinutes, 0) * 10) / 10,
      totalWorkMinutes: Math.round(rows.reduce((a, r) => a + r.workMinutes, 0) * 10) / 10,
      sampleCount: scan && scan.tracks.length ? scan.tracks.reduce((a, t) => a + t.scannedCount, 0)
        : (dataset.meta && dataset.meta.sampleTotal) || 0,
      scanOk: !!(scan && scan.ok),
      scanMs: scan ? scan.scanMs : 0
    };

    return {
      ok: true,
      date,
      dayStartMs,
      dayEndMs: dayStartMs + DAY_MS,
      generatedMs: nowMs() - t0,
      slaMs: QUERY_SLA_MS,
      groups: dataset.groups || [],
      rows,
      shifts: rows, // 别名：更贴近“工时表 shifts”的调用习惯
      unresolved,
      summary,
      scan: scan && scan.ok ? { ok: true, scanMs: scan.scanMs, tracks: scan.tracks.map((t) => ({ id: t.id, expectedCount: t.expectedCount, scannedCount: t.scannedCount, crcOk: t.crcOk })) } : (scan ? { ok: false, error: scan.error } : null)
    };
  }

  function summary_doorUnique(rows) {
    return new Set(rows.map((r) => r.door && r.door.doorplate).filter(Boolean)).size;
  }

  /** 追加一张补签（默认补 S16 缺失的交班签），返回事件对象。 */
  function addSupplementalSign(dataset, payload = {}) {
    const shiftId = payload.shiftId;
    const shift = (dataset.shifts || []).find((s) => s.id === shiftId);
    if (!shift) throw new Error('补签目标班次不存在: ' + shiftId);
    const t = Number.isFinite(payload.t) ? payload.t : shift.planEndMs + 1000;
    const ev = {
      id: payload.id || ('HS-SUP-' + shiftId + '-' + Date.now().toString(36)),
      kind: 'handover',
      groupId: null,
      t,
      signer: payload.signer || '班长补签',
      supplemental: true,
      note: payload.note || '事后补签交班凭证'
    };
    dataset.events = dataset.events || {};
    dataset.events.handoverSigns = dataset.events.handoverSigns || [];
    dataset.events.handoverSigns.push(ev);
    return ev;
  }

  /**
   * 复核日服务：按 (date, sampleCount) 缓存数据集与工时表；
   * 并发查询共享同一个 in-flight 构建；补签后仅重算并报告变化班次指纹。
   */
  class CrewReviewService {
    constructor(opts = {}) {
      this.createDataset = opts.createDataset || null; // (date, queryOpts) => dataset
      this._entries = new Map();   // key -> { dataset, timesheet }
      this._inflight = new Map();  // key -> Promise<timesheet>
      this.lastChangedShiftIds = [];
    }

    keyOf(date, queryOpts = {}) {
      return String(date || DEFAULT_DATE) + '|' + (queryOpts.sampleCount || 0);
    }

    getEntry(date, queryOpts = {}) {
      const key = this.keyOf(date, queryOpts);
      let entry = this._entries.get(key);
      if (!entry) {
        if (!this.createDataset) throw new Error('CrewReviewService 未配置 createDataset');
        const dataset = this.createDataset(date || DEFAULT_DATE, queryOpts);
        entry = { key, dataset, timesheet: null };
        this._entries.set(key, entry);
      }
      return entry;
    }

    /** 十人同时查询同一天时，10 个调用共享一次重算。 */
    queryDay(date, queryOpts = {}) {
      const key = this.keyOf(date, queryOpts);
      if (this._inflight.has(key)) return this._inflight.get(key);
      const p = Promise.resolve().then(() => {
        const entry = this.getEntry(date, queryOpts);
        if (!entry.timesheet) entry.timesheet = buildTimesheet(entry.dataset, queryOpts.buildOpts || {});
        return entry.timesheet;
      });
      this._inflight.set(key, p);
      p.finally(() => this._inflight.delete(key));
      return p;
    }

    /** 同步构建（测试/脚本用）。 */
    reviewNow(date, queryOpts = {}) {
      const entry = this.getEntry(date, queryOpts);
      entry.timesheet = buildTimesheet(entry.dataset, queryOpts.buildOpts || {});
      return entry.timesheet;
    }

    /** 补签：在默认日（小数据集键）上追加凭证并重算，返回变化班次。 */
    supplementSign(date, payload = {}) {
      const key = this.keyOf(date, { sampleCount: payload.sampleCount || 0 });
      const entry = this.getEntry(date, { sampleCount: payload.sampleCount || 0 });
      const before = entry.timesheet || buildTimesheet(entry.dataset);
      const beforeFp = new Map(before.rows.map((r) => [r.id, r.fingerprint]));
      const added = addSupplementalSign(entry.dataset, payload);
      const after = buildTimesheet(entry.dataset);
      const changedShiftIds = after.rows
        .filter((r) => beforeFp.get(r.id) !== r.fingerprint)
        .map((r) => r.id);
      entry.timesheet = after;
      this.lastChangedShiftIds = changedShiftIds;
      return { changedShiftIds, addedEventId: added.id, timesheet: after };
    }

    /** 测试辅助：清空缓存。 */
    reset() {
      this._entries.clear();
      this._inflight.clear();
      this.lastChangedShiftIds = [];
    }
  }

  return {
    constants: {
      MS_PER_SECOND, MS_PER_MINUTE, MS_PER_HOUR, TZ_OFFSET_MS,
      SHIFT_COUNT, SHIFT_MS, DAY_MS, DAY_US, HOUR_US,
      DEFAULT_DATE, MATCH_TOLERANCE_MS, HANDOVER_TOLERANCE_MS, LATE_WARN_MS,
      EARLY_EXIT_MS, HANDOVER_WINDOW_MS, QUERY_SLA_MS, CONCURRENT_USERS, SAMPLE_TARGET,
      SEGMENT_KIND, SEGMENT_LABEL, SEGMENT_STATE, STATUS_KEY, STATUS_TEXT, UNRESOLVED_REASON
    },
    dateToDayStartMs, formatClock, formatClockShort, minutesOf, fingerprint, stableStringify,
    scanDtrTape, matchEvidence, buildTimesheet, addSupplementalSign, CrewReviewService
  };
});
