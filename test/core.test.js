'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const DTR = require('../src/dtr-core.js');

function canonParse(res) {
  return res.tracks.map((t) => ({
    id: t.id,
    status: t.status,
    count: t.points.length,
    points: t.points.map((p) => [p.tUs, p.v])
  }));
}

function canonStream(parser) {
  return parser.tracks.map((t) => ({
    id: t.id,
    status: t.status,
    count: t.points.length,
    points: t.points.map((p) => [p.tUs.toString(), p.v])
  }));
}

function feedChunked(bytes, chunkSizeOrPlan) {
  const parser = new DTR.TapeStream();
  if (typeof chunkSizeOrPlan === 'number') {
    for (let off = 0; off < bytes.length; off += chunkSizeOrPlan) {
      parser.feed(bytes.subarray(off, Math.min(bytes.length, off + chunkSizeOrPlan)));
    }
  } else {
    let off = 0;
    for (const size of chunkSizeOrPlan) {
      parser.feed(bytes.subarray(off, Math.min(bytes.length, off + size)));
      off += size;
    }
    if (off < bytes.length) parser.feed(bytes.subarray(off));
  }
  return parser;
}

test('格式往返：空轨 + 多轨样点，一次解析正确', () => {
  const samples2 = [];
  for (let i = 0; i < 30; i++) {
    samples2.push({ t: BigInt(i * 100000 + 7), v: Math.sin(i * 0.7) * 10 + i * 0.125 });
  }
  const { bytes } = DTR.buildTape({
    tapeId: 1, seed: 2,
    tracks: [{ id: 1, samples: [] }, { id: 2, samples: samples2 }]
  });
  assert.equal(bytes.length, bytes.length);
  const res = DTR.parseAll(bytes);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.tracks[0].status, 'empty');
  assert.equal(res.tracks[0].points.length, 0);
  assert.equal(res.tracks[1].status, 'complete');
  assert.equal(res.tracks[1].points.length, 30);
  assert.equal(res.tracks[1].points[0].tUs, '7');
  assert.equal(res.tracks[1].points[1].tUs, '100007');
  assert.ok(Object.is(res.tracks[1].points[3].v, samples2[3].v));
});

test('64KiB 基准试带字节数精确且可解析', () => {
  const bytes = DTR.buildBenchTape(12345, 65536);
  assert.equal(bytes.length, 65536);
  const res = DTR.parseAll(bytes);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.tracks.length, 2);
  assert.ok(res.tracks[0].points.length > 1000);
  assert.ok(res.tracks[1].points.length > 1000);
});

test('魔数/CRC 损坏被检出', () => {
  const built = DTR.buildTape({
    seed: 9,
    tracks: [{ id: 1, samples: [] }, { id: 2, samples: [{ t: 1n, v: 1.5 }, { t: 2n, v: -2.25 }] }]
  });
  // 翻转轨2第一个样点读数 f64 内部的字节 → 轨 END 的 recordsCrc 必须失败
  const bad = built.bytes.slice();
  const corruptAt = built.layout.tracks[1].recordOffsets[0] + 10;
  bad[corruptAt] ^= 0xff;
  const res = DTR.parseAll(bad);
  assert.equal(res.ok, false);
  assert.match(res.error || '', /CRC|非法|标记|计数/);

  // 魔数损坏
  const badMagic = built.bytes.slice();
  badMagic[0] ^= 0xff;
  const res2 = DTR.parseAll(badMagic);
  assert.equal(res2.ok, false);
  assert.match(res2.error || '', /魔数/);
});

test('流式分块与一次送达逐点相同（固定分块尺寸）', () => {
  const rng = DTR.mulberry32(4242);
  for (let caseIdx = 0; caseIdx < 40; caseIdx++) {
    const n1 = Math.floor(rng() * 5);
    const n2 = Math.floor(rng() * 80);
    const mk = (n) => Array.from({ length: n }, (_, i) => ({
      t: BigInt(i * (1 + Math.floor(rng() * 999)) + Math.floor(rng() * 1000)),
      v: (rng() * 2 - 1) * 1000 + (rng() - 0.5)
    }));
    const { bytes } = DTR.buildTape({ seed: caseIdx, tracks: [{ id: 1, samples: mk(n1) }, { id: 2, samples: mk(n2) }] });
    const expected = canonParse(DTR.parseAll(bytes));
    for (const chunk of [1, 2, 7, 16, 17, 64, 4096, bytes.length]) {
      const p = feedChunked(bytes, chunk);
      assert.equal(p.phase, 'done', `case ${caseIdx} chunk ${chunk}: ${p.errorMessage}`);
      assert.deepStrictEqual(canonStream(p), expected, `case ${caseIdx} chunk ${chunk}`);
    }
  }
});

test('任意随机切分计划与“中点暂停后续传”等价', () => {
  const rng = DTR.mulberry32(998877);
  for (let caseIdx = 0; caseIdx < 120; caseIdx++) {
    const n2 = 1 + Math.floor(rng() * 120);
    const samples = Array.from({ length: n2 }, (_, i) => ({
      t: BigInt(i * 100000 + caseIdx),
      v: Math.sin(i * 0.37 + caseIdx) * 5 + rng()
    }));
    const built = DTR.buildTape({ seed: caseIdx + 1, tracks: [{ id: 1, samples: [] }, { id: 2, samples: samples }] });
    const full = built.bytes;
    const expected = canonParse(DTR.parseAll(full));

    // 随机字节切分序列（含 1 字节块）
    const plan = [];
    let remaining = full.length;
    while (remaining > 0) {
      const size = 1 + Math.floor(rng() * 256);
      plan.push(Math.min(size, remaining));
      remaining -= Math.min(size, remaining);
    }
    const p1 = feedChunked(full, plan);
    assert.equal(p1.phase, 'done', p1.errorMessage);
    assert.deepStrictEqual(canonStream(p1), expected);

    // 精确切在某个样点记录内部：先喂前缀（模拟暂停），再分块喂后缀
    const recIdx = Math.floor(rng() * n2);
    const cut = built.layout.tracks[1].recordOffsets[recIdx] + 1 + Math.floor(rng() * 15);
    const parser = new DTR.TapeStream();
    parser.feed(full.subarray(0, cut));
    const pausedTrack = parser.tracks[1];
    assert.ok(pausedTrack.partialBytes > 0 && pausedTrack.partialBytes < 16);
    assert.equal(pausedTrack.points.length, recIdx); // 切点所在记录尚未收全
    const suffix = full.subarray(cut);
    let soff = 0;
    while (soff < suffix.length) {
      const step = 1 + Math.floor(rng() * 23);
      parser.feed(suffix.subarray(soff, Math.min(suffix.length, soff + step)));
      soff += step;
    }
    assert.equal(parser.phase, 'done', parser.errorMessage);
    assert.deepStrictEqual(canonStream(parser), expected);
  }
});

test('几何投影对空数据安全且坐标有限', () => {
  const g0 = DTR.computeChartGeometry([], 600, 260);
  assert.equal(g0.hasData, false);
  const g1 = DTR.computeChartGeometry([{ t: 0, v: 1 }, { t: 1000, v: 2 }], 600, 260);
  assert.equal(g1.hasData, true);
  for (const [x, y] of g1.path) assert.ok(Number.isFinite(x) && Number.isFinite(y));
});
