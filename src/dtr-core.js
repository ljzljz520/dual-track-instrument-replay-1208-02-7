/*!
 * DTRTAPE1 — 双轨仪表试带二进制格式与字节级流式解析核心（零依赖）。
 *
 * 布局（小端）：
 *   容器头 32B:  magic "DTRTAPE1"(8) u16 version u16 headerSize u16 trackCount
 *                u16 flags u32 tapeId u32 seed u32 payloadLength u32 headerCrc32
 *   轨道段（每轨）:
 *     轨头 24B:  u32 tag("TRK1"/"TRK2") u16 trackId u16 kind u32 sampleCount
 *                u16 sampleSize(=16) u16 trackFlags u32 bodyLength u32 reserved
 *     样点记录 16B × N:  u64 timestampUs | f64 reading（位精确往返）
 *     轨结束标记 16B: u32 "END!" u32 count u32 recordsCrc32 u32 reserved
 *   可选填充块: u32 "PAD!" u32 padBytes + zeros（用于把试带补齐到整 64KiB）
 *   容器结束标记 12B: u32 "TEND" u32 payloadCrc32 u32 trackCount
 *                   payloadCrc 覆盖容器头之后到 TEND 之前的全部字节（轨道段+PAD）
 *
 * 解析器是纯字节流状态机：同一份完整字节无论“一次送达”还是“任意分块、
 * 任意位置暂停后续传”，最终确认的样点逐点相同。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    global.DTRCore = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function () {
  'use strict';

  const MAGIC_BYTES = [0x44, 0x54, 0x52, 0x54, 0x41, 0x50, 0x45, 0x31]; // DTRTAPE1
  const FORMAT_VERSION = 1;
  const HEADER_SIZE = 32;
  const TRACK_HEADER_SIZE = 24;
  const SAMPLE_SIZE = 16;
  const TRACK_END_SIZE = 16;
  const TAPE_END_SIZE = 12;
  const PAD_HEADER_SIZE = 8;

  function fourCC(s) {
    return ((s.charCodeAt(0)) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
  }
  const TAG = {
    TRK1: fourCC('TRK1'),
    TRK2: fourCC('TRK2'),
    END: fourCC('END!'),
    TEND: fourCC('TEND'),
    PAD: fourCC('PAD!')
  };
  const TRACK_TAG = { 1: TAG.TRK1, 2: TAG.TRK2 };

  // ---- CRC32（表驱动，支持流式续算）-------------------------------------
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32Update(crcReg, bytes, start = 0, end = bytes.length) {
    let c = crcReg >>> 0;
    for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return c >>> 0;
  }
  function crc32Final(crcReg) {
    return (crcReg ^ 0xffffffff) >>> 0;
  }
  function crc32(bytes, start, end) {
    return crc32Final(crc32Update(0xffffffff, bytes, start, end === undefined ? bytes.length : end));
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function toTimestampBigInt(t) {
    if (typeof t === 'bigint') return t;
    if (typeof t === 'number') {
      if (!Number.isFinite(t) || t < 0 || !Number.isSafeInteger(Math.trunc(t))) {
        throw new Error('DTR: 时刻必须是非负安全整数微秒');
      }
      return BigInt(Math.trunc(t));
    }
    if (typeof t === 'string' && /^\d+$/.test(t)) return BigInt(t);
    throw new Error('DTR: 无法识别的时刻: ' + String(t));
  }

  function alloc(size) {
    return new Uint8Array(size);
  }

  /**
   * 构建一条完整试带。
   * spec: { tapeId?, seed?, targetBytes?, tracks: [{ id, samples: [{t, v}] }] }
   * 返回 { bytes, layout }。targetBytes 给定且大于自然长度时插入 PAD 块补齐到精确字节数。
   */
  function buildTape(spec) {
    const tracks = spec.tracks.map((tr, i) => {
      if (tr.id !== 1 && tr.id !== 2) throw new Error('DTR: 双轨只支持 track id 1/2');
      if (i > 0 && tr.id === spec.tracks[i - 1].id) throw new Error('DTR: 轨道 id 重复');
      return { id: tr.id, samples: tr.samples || [] };
    });
    if (tracks.length !== 2) throw new Error('DTR: 需要两条轨道');

    const sectionsSize = tracks.reduce((sum, tr) => sum + TRACK_HEADER_SIZE + tr.samples.length * SAMPLE_SIZE + TRACK_END_SIZE, 0);
    const naturalSize = HEADER_SIZE + sectionsSize + TAPE_END_SIZE;
    let padLen = 0;
    let totalSize = naturalSize;
    if (spec.targetBytes !== undefined && spec.targetBytes !== null) {
      const target = spec.targetBytes | 0;
      padLen = target - naturalSize - PAD_HEADER_SIZE;
      if (padLen < 0) throw new Error('DTR: targetBytes 太小，无法容纳数据');
      totalSize = target;
    }
    const bytes = alloc(totalSize);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    bytes.set(MAGIC_BYTES, 0);
    dv.setUint16(8, FORMAT_VERSION, true);
    dv.setUint16(10, HEADER_SIZE, true);
    dv.setUint16(12, tracks.length, true);
    dv.setUint16(14, spec.flags || 0, true);
    dv.setUint32(16, (spec.tapeId || 0) >>> 0, true);
    dv.setUint32(20, (spec.seed || 0) >>> 0, true);
    dv.setUint32(24, totalSize - HEADER_SIZE, true);
    dv.setUint32(28, crc32(bytes, 0, 28), true);

    const layout = {
      totalSize,
      headerSize: HEADER_SIZE,
      tapeEndStart: 0,
      padStart: 0,
      padLength: padLen,
      tracks: []
    };

    let off = HEADER_SIZE;
    let sectionsCrcReg = 0xffffffff;
    for (const tr of tracks) {
      const sectionStart = off;
      let recordCrcReg = 0xffffffff;
      dv.setUint32(off, TRACK_TAG[tr.id], true); off += 4;
      dv.setUint16(off, tr.id, true); off += 2;
      dv.setUint16(off, 1, true); off += 2; // kind = 仪表波形通道
      dv.setUint32(off, tr.samples.length >>> 0, true); off += 4;
      dv.setUint16(off, SAMPLE_SIZE, true); off += 2;
      dv.setUint16(off, 1, true); off += 2; // trackFlags: CRC 有效
      dv.setUint32(off, tr.samples.length * SAMPLE_SIZE + TRACK_END_SIZE, true); off += 4;
      dv.setUint32(off, 0, true); off += 4; // reserved
      const recordsStart = off;
      const recordOffsets = [];
      for (const s of tr.samples) {
        recordOffsets.push(off);
        dv.setBigUint64(off, toTimestampBigInt(s.t), true);
        dv.setFloat64(off + 8, Number(s.v), true);
        recordCrcReg = crc32Update(recordCrcReg, bytes, off, off + SAMPLE_SIZE);
        off += SAMPLE_SIZE;
      }
      const endStart = off;
      dv.setUint32(off, TAG.END, true); off += 4;
      dv.setUint32(off, tr.samples.length >>> 0, true); off += 4;
      dv.setUint32(off, crc32Final(recordCrcReg), true); off += 4;
      dv.setUint32(off, 0, true); off += 4;
      const sectionEnd = off;
      sectionsCrcReg = crc32Update(sectionsCrcReg, bytes, sectionStart, sectionEnd);
      layout.tracks.push({
        id: tr.id,
        sectionStart,
        headerStart: sectionStart,
        recordsStart,
        recordOffsets,
        endStart,
        sectionEnd,
        expectedCount: tr.samples.length
      });
    }

    if (padLen > 0) {
      layout.padStart = off;
      dv.setUint32(off, TAG.PAD, true); off += 4;
      dv.setUint32(off, padLen >>> 0, true); off += 4;
      // 填充区保持零
      off += padLen;
      // 整带 CRC 覆盖容器头之后、TEND 之前的全部字节（轨道段 + PAD 块）
      sectionsCrcReg = crc32Update(sectionsCrcReg, bytes, layout.padStart, off);
    }
    layout.tapeEndStart = off;
    dv.setUint32(off, TAG.TEND, true); off += 4;
    dv.setUint32(off, crc32Final(sectionsCrcReg), true); off += 4;
    dv.setUint32(off, tracks.length, true); off += 4;
    if (off !== totalSize) throw new Error('DTR: 内部长度计算错误');

    return { bytes, layout };
  }

  /** 生成一条精确 targetBytes（默认 64KiB）的双轨基准试带，数据确定性。 */
  function buildBenchTape(seed, targetBytes = 65536) {
    const fixed = HEADER_SIZE + 2 * TRACK_HEADER_SIZE + 2 * TRACK_END_SIZE + TAPE_END_SIZE + PAD_HEADER_SIZE;
    const totalRecords = Math.max(2, Math.floor((targetBytes - fixed) / SAMPLE_SIZE));
    const n1 = Math.floor(totalRecords / 2);
    const n2 = totalRecords - n1;
    const rng = mulberry32(seed >>> 0);
    const tracks = [1, 2].map((id, ti) => {
      const n = ti === 0 ? n1 : n2;
      const samples = new Array(n);
      const phase = rng() * Math.PI * 2;
      for (let i = 0; i < n; i++) {
        const tUs = (BigInt(i) * 10000n + BigInt(ti) * 5000n);
        const v =
          2.4 +
          1.15 * Math.sin(i * 0.071 + phase + ti * 1.7) +
          0.38 * Math.sin(i * 0.019 + seed * 0.001) +
          (rng() - 0.5) * 0.12;
        samples[i] = { t: tUs, v: Number(v.toFixed(9)) };
      }
      return { id, samples };
    });
    return buildTape({ tapeId: 0xBEEF0000 ^ (seed >>> 0), seed: seed >>> 0, targetBytes, tracks }).bytes;
  }

  // ---- 增量流式解析器 -----------------------------------------------------

  const PHASE = {
    HEADER: 'header',
    SECTION: 'section',
    RECORDS: 'records',
    TRACK_END: 'trackEnd',
    TAIL: 'tail',
    DONE: 'done',
    ERROR: 'error'
  };

  class TapeStream {
    /**
     * opts.onEvent(event)：event 类型
     *   {type:'track-update', track}  每确认一个样点（或一批后）
     *   {type:'track-end', track}     某轨 END 标记校验通过
     *   {type:'tape-end', info}        整条 TEND 收齐且校验通过（结束标记收齐时刻点）
     *   {type:'error', message}
     */
    constructor(opts = {}) {
      this.onEvent = opts.onEvent || null;
      this.buf = alloc(0);
      this.phase = PHASE.HEADER;
      this.header = null;
      this.tracks = [];
      this.active = null;
      this.trackSectionsDone = 0;
      this.tapeCrcReg = 0xffffffff;
      this.tapeCrcField = 0;
      this.ended = false;
      this.errorMessage = null;
      this.totalFed = 0;
    }

    _emit(ev) { if (this.onEvent) this.onEvent(ev); }

    feed(chunk) {
      if (!chunk || chunk.length === 0) return this;
      this.totalFed += chunk.length;
      if (this.phase === PHASE.DONE) return this; // 结束后的多余字节忽略
      const merged = alloc(this.buf.length + chunk.length);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
      this._pump();
      return this;
    }

    _take(n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.slice(n);
      return out;
    }

    _pump() {
      let guard = 0;
      while (this.phase !== PHASE.DONE && this.phase !== PHASE.ERROR && guard++ < 100000) {
        if (!this._step()) break;
      }
    }

    _fail(message) {
      this.phase = PHASE.ERROR;
      this.errorMessage = message;
      this._emit({ type: 'error', message });
    }

    _step() {
      const b = this.buf;
      switch (this.phase) {
        case PHASE.HEADER: {
          if (b.length < HEADER_SIZE) return false;
          const h = this._take(HEADER_SIZE);
          for (let i = 0; i < 8; i++) if (h[i] !== MAGIC_BYTES[i]) return this._fail('试带魔数不匹配，不是 DTRTAPE1 试带');
          const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
          const version = dv.getUint16(8, true);
          if (version !== FORMAT_VERSION) return this._fail('不支持的格式版本: ' + version);
          const headerSize = dv.getUint16(10, true);
          if (headerSize !== HEADER_SIZE) return this._fail('头部长度异常: ' + headerSize);
          const trackCount = dv.getUint16(12, true);
          if (trackCount !== 2) return this._fail('本回放窗只支持双轨试带，收到轨道数 ' + trackCount);
          const crcStored = dv.getUint32(28, true);
          if (crc32(h, 0, 28) !== crcStored) return this._fail('容器头部 CRC 校验失败');
          this.header = {
            version, headerSize, trackCount,
            flags: dv.getUint16(14, true),
            tapeId: dv.getUint32(16, true),
            seed: dv.getUint32(20, true),
            payloadLength: dv.getUint32(24, true)
          };
          this.phase = PHASE.SECTION;
          return true;
        }
        case PHASE.SECTION: {
          if (b.length < TRACK_HEADER_SIZE) return false;
          const h = this._take(TRACK_HEADER_SIZE);
          this.tapeCrcReg = crc32Update(this.tapeCrcReg, h, 0, TRACK_HEADER_SIZE);
          const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
          const tag = dv.getUint32(0, true);
          const trackId = dv.getUint16(4, true);
          const expectedTag = TRACK_TAG[trackId];
          if (tag !== expectedTag) return this._fail('轨道段标记异常: 0x' + tag.toString(16));
          if (trackId !== this.tracks.length + 1) return this._fail('轨道顺序异常: 期望轨道 ' + (this.tracks.length + 1) + '，收到 ' + trackId);
          const sampleCount = dv.getUint32(8, true);
          const sampleSize = dv.getUint16(12, true);
          if (sampleSize !== SAMPLE_SIZE) return this._fail('样点长度异常: ' + sampleSize);
          const track = {
            id: trackId,
            kind: dv.getUint16(6, true),
            expectedCount: sampleCount,
            sampleSize,
            bodyLength: dv.getUint32(16, true),
            points: [],
            recordCrcReg: 0xffffffff,
            partialBytes: 0,
            status: 'receiving', // receiving | empty | complete
            crcOk: false,
            bytesConsumed: TRACK_HEADER_SIZE
          };
          this.tracks.push(track);
          this.active = track;
          this.phase = PHASE.RECORDS;
          return true;
        }
        case PHASE.RECORDS: {
          const tr = this.active;
          while (tr.points.length < tr.expectedCount && this.buf.length >= SAMPLE_SIZE) {
            const rec = this._take(SAMPLE_SIZE);
            this.tapeCrcReg = crc32Update(this.tapeCrcReg, rec, 0, SAMPLE_SIZE);
            tr.recordCrcReg = crc32Update(tr.recordCrcReg, rec, 0, SAMPLE_SIZE);
            const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
            const tUs = dv.getBigUint64(0, true);
            const v = dv.getFloat64(8, true);
            if (!Number.isFinite(v)) return this._fail('轨道 ' + tr.id + ' 出现非法读数（NaN/Infinity）');
            tr.points.push({ tUs, t: Number(tUs), v });
            tr.bytesConsumed += SAMPLE_SIZE;
          }
          if (tr.points.length >= tr.expectedCount) {
            tr.partialBytes = 0;
            this.phase = PHASE.TRACK_END;
            return true;
          }
          // 剩余不足一个样点记录：正是“停在某个样点字节中间”的状态
          tr.partialBytes = this.buf.length;
          if (tr.partialBytes > 0 || tr.points.length > 0) {
            this._emit({ type: 'track-update', track: tr });
          }
          return false;
        }
        case PHASE.TRACK_END: {
          const tr = this.active;
          if (b.length < TRACK_END_SIZE) return false;
          const e = this._take(TRACK_END_SIZE);
          this.tapeCrcReg = crc32Update(this.tapeCrcReg, e, 0, TRACK_END_SIZE);
          const dv = new DataView(e.buffer, e.byteOffset, e.byteLength);
          if (dv.getUint32(0, true) !== TAG.END) return this._fail('轨道 ' + tr.id + ' 结束标记缺失');
          const count = dv.getUint32(4, true);
          const crcStored = dv.getUint32(8, true);
          if (count !== tr.expectedCount || count !== tr.points.length) {
            return this._fail('轨道 ' + tr.id + ' 样点计数不一致: 标记 ' + count + ' / 头部 ' + tr.expectedCount + ' / 实收 ' + tr.points.length);
          }
          if (crc32Final(tr.recordCrcReg) !== crcStored) return this._fail('轨道 ' + tr.id + ' 样点 CRC 校验失败（字节可能损坏）');
          tr.crcOk = true;
          tr.status = tr.points.length === 0 ? 'empty' : 'complete';
          tr.partialBytes = 0;
          tr.bytesConsumed += TRACK_END_SIZE;
          this.trackSectionsDone++;
          this._emit({ type: 'track-end', track: tr });
          this.active = null;
          this.phase = this.trackSectionsDone >= (this.header ? this.header.trackCount : 2) ? PHASE.TAIL : PHASE.SECTION;
          return true;
        }
        case PHASE.TAIL: {
          if (b.length < 4) return false;
          const tag = new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
          if (tag === TAG.PAD) {
            if (b.length < PAD_HEADER_SIZE) return false;
            const h = this._take(PAD_HEADER_SIZE);
            this.tapeCrcReg = crc32Update(this.tapeCrcReg, h, 0, PAD_HEADER_SIZE);
            const padLen = new DataView(h.buffer, h.byteOffset, h.byteLength).getUint32(4, true);
            if (this.buf.length < padLen) return false;
            const pad = this._take(padLen);
            this.tapeCrcReg = crc32Update(this.tapeCrcReg, pad, 0, padLen);
            return true;
          }
          if (tag === TAG.TEND) {
            if (b.length < TAPE_END_SIZE) return false;
            const tail = this._take(TAPE_END_SIZE);
            const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
            const crcStored = dv.getUint32(4, true);
            const sectionCount = dv.getUint32(8, true);
            if (crc32Final(this.tapeCrcReg) !== crcStored) return this._fail('整条试带 sections CRC 校验失败');
            if (sectionCount !== this.tracks.length) return this._fail('容器结束标记轨道数不一致');
            this.tapeCrcField = crcStored;
            this.ended = true;
            this.phase = PHASE.DONE;
            this._emit({ type: 'tape-end', info: { trackCount: this.tracks.length, bytesFed: this.totalFed } });
            return true;
          }
          return this._fail('容器尾部出现未知标记: 0x' + tag.toString(16));
        }
        default:
          return false;
      }
    }
  }

  /** 一次性解析整条试带（等价于任意分块流式解析的最终结果）。 */
  function parseAll(bytes) {
    const parser = new TapeStream();
    parser.feed(bytes);
    return {
      ok: parser.phase === PHASE.DONE,
      phase: parser.phase,
      error: parser.errorMessage,
      header: parser.header,
      tracks: parser.tracks.map((t) => ({
        id: t.id,
        expectedCount: t.expectedCount,
        status: t.status,
        crcOk: t.crcOk,
        points: t.points.map((p) => ({ tUs: p.tUs.toString(), t: p.t, v: p.v }))
      }))
    };
  }

  // ---- 图表几何（浏览器 Canvas 与 Node 基准共用同一套投影）---------------

  function computeChartGeometry(points, width, height, opts = {}) {
    const padL = opts.padL ?? 58;
    const padR = opts.padR ?? 18;
    const padT = opts.padT ?? 14;
    const padB = opts.padB ?? 26;
    const w = Math.max(10, width - padL - padR);
    const h = Math.max(10, height - padT - padB);
    if (!points.length) {
      return { width, height, padL, padR, padT, padB, plotW: w, plotH: h, hasData: false, path: [], ticksX: [], ticksY: [] };
    }
    let tMin = Infinity, tMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (const p of points) {
      if (p.t < tMin) tMin = p.t;
      if (p.t > tMax) tMax = p.t;
      if (p.v < vMin) vMin = p.v;
      if (p.v > vMax) vMax = p.v;
    }
    if (tMax === tMin) { tMin -= 1; tMax += 1; }
    const vSpan = vMax - vMin || 1;
    vMin -= vSpan * 0.12; vMax += vSpan * 0.12;
    const tSpan = tMax - tMin;
    const xOf = (t) => padL + ((t - tMin) / tSpan) * w;
    const yOf = (v) => padT + (1 - (v - vMin) / (vMax - vMin)) * h;
    const path = points.map((p) => [xOf(p.t), yOf(p.v)]);
    const ticksX = [];
    const xTickCount = 6;
    for (let i = 0; i <= xTickCount; i++) {
      const t = tMin + (tSpan * i) / xTickCount;
      ticksX.push({ x: xOf(t), value: t });
    }
    const ticksY = [];
    const yTickCount = 4;
    for (let i = 0; i <= yTickCount; i++) {
      const v = vMin + ((vMax - vMin) * i) / yTickCount;
      ticksY.push({ y: yOf(v), value: v });
    }
    return { width, height, padL, padR, padT, padB, plotW: w, plotH: h, hasData: true, path, ticksX, ticksY, xOf, yOf, tMin, tMax, vMin, vMax };
  }

  function formatTimeUs(tUs) {
    if (tUs >= 1_000_000) return (tUs / 1_000_000).toFixed(3) + ' s';
    if (tUs >= 1000) return (tUs / 1000).toFixed(3) + ' ms';
    return tUs + ' µs';
  }

  function percentile(sortedAsc, p) {
    if (!sortedAsc.length) return 0;
    const idx = Math.min(sortedAsc.length - 1, Math.ceil((p / 100) * sortedAsc.length) - 1);
    return sortedAsc[idx];
  }

  function summarizeLatencies(values) {
    const sorted = Array.from(values).sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    return {
      count: sorted.length,
      min: sorted[0],
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted[sorted.length - 1],
      mean: sum / sorted.length
    };
  }

  return {
    constants: {
      MAGIC_BYTES, FORMAT_VERSION, HEADER_SIZE, TRACK_HEADER_SIZE, SAMPLE_SIZE,
      TRACK_END_SIZE, TAPE_END_SIZE, PAD_HEADER_SIZE, TAG
    },
    crc32, crc32Update, crc32Final, mulberry32,
    buildTape, buildBenchTape,
    TapeStream, parseAll,
    computeChartGeometry, formatTimeUs,
    percentile, summarizeLatencies
  };
});
