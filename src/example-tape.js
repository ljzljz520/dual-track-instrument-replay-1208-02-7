/*!
 * 示例试带场景（浏览器与 Node 共用同一份确定性字节）。
 *
 * 整条 canonical 试带包含两条轨道：
 *   轨道 1：0 个采样点，END 标记齐全 —— 打开即“无采样”，曲线为空。
 *   轨道 2：24 个确定性采样点；开放送的前缀恰好切在第 11 个样点
 *          （下标 10）记录的第 11 字节处（16B 记录的字节中间），
 *          此前只有 10 个收全的样点 —— 状态“等待续传”，曲线止于第 10 点。
 * 续传后缀 = 切点之后的全部字节；经同一个 TapeStream 喂入后，
 * 各点时刻/读数与整条一次送达逐点相同。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./dtr-core.js'));
  } else {
    global.DTRExample = factory(global.DTRCore);
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function (DTRCore) {
  'use strict';

  const SCENARIO_SEED = 20261208;
  const TRACK2_SAMPLE_COUNT = 24;
  const PAUSE_RECORD_INDEX = 10;   // 切在第 11 个样点（0-based 10）
  const PAUSE_BYTE_IN_RECORD = 11; // 该 16B 记录已收 11 字节（时间戳 8B + 读数前 3B）

  function buildTrack2Samples() {
    const rng = DTRCore.mulberry32(SCENARIO_SEED ^ 0x51A7);
    const samples = [];
    for (let i = 0; i < TRACK2_SAMPLE_COUNT; i++) {
      const tUs = i * 100000; // 0 .. 2.3 s，步长 100 ms
      const jitter = (rng() - 0.5) * 0.06;
      const v = 3.15
        + 1.05 * Math.sin(i * 0.55)
        + 0.34 * Math.sin(i * 1.7 + 0.6)
        + jitter;
      samples.push({ t: BigInt(tUs), v: Number(v.toFixed(9)) });
    }
    return samples;
  }

  let cached = null;

  function buildScenario() {
    if (cached) return cached;
    const track2Samples = buildTrack2Samples();
    const built = DTRCore.buildTape({
      tapeId: 0xD7A1E001,
      seed: SCENARIO_SEED,
      tracks: [
        { id: 1, samples: [] },
        { id: 2, samples: track2Samples }
      ]
    });

    const track2Layout = built.layout.tracks[1];
    const pauseCut = track2Layout.recordOffsets[PAUSE_RECORD_INDEX] + PAUSE_BYTE_IN_RECORD;
    if (pauseCut >= built.bytes.length) throw new Error('示例切点超出试带长度');
    // 切点必须落在某个样点记录内部（非记录边界）
    const recStart = track2Layout.recordOffsets[PAUSE_RECORD_INDEX];
    if (!(pauseCut > recStart && pauseCut < recStart + DTRCore.constants.SAMPLE_SIZE)) {
      throw new Error('示例切点不在样点记录字节中间');
    }

    const prefix = built.bytes.slice(0, pauseCut);
    const suffix = built.bytes.slice(pauseCut);
    const oneShot = DTRCore.parseAll(built.bytes);

    cached = {
      seed: SCENARIO_SEED,
      full: built.bytes,
      prefix,
      suffix,
      pauseCut,
      pause: {
        trackId: 2,
        recordIndex: PAUSE_RECORD_INDEX,
        recordNumber: PAUSE_RECORD_INDEX + 1,
        byteOffsetInRecord: PAUSE_BYTE_IN_RECORD,
        recordSize: DTRCore.constants.SAMPLE_SIZE,
        partialBytes: PAUSE_BYTE_IN_RECORD,
        confirmedBeforePause: PAUSE_RECORD_INDEX
      },
      oneShotTracks: oneShot.tracks,
      track2SampleCount: TRACK2_SAMPLE_COUNT
    };
    return cached;
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  return {
    SCENARIO_SEED,
    TRACK2_SAMPLE_COUNT,
    PAUSE_RECORD_INDEX,
    PAUSE_BYTE_IN_RECORD,
    buildScenario,
    bytesToBase64,
    base64ToBytes
  };
});
