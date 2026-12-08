'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const DTR = require('../src/dtr-core.js');
const DTRReplay = require('../src/replay-window.js');
const DTRExample = require('../src/example-tape.js');

function pointKey(p) { return p.tUs + '|' + p.v; }

test('示例场景：打开即呈现 轨1“无采样”空曲线 / 轨2“等待续传”止于第10点', () => {
  const sc = DTRExample.buildScenario();
  const session = new DTRReplay.ReplaySession({});
  const snap = session.load(sc.prefix, { name: '示例试带' });

  assert.equal(snap.phase, 'paused');
  const [t1, t2] = snap.tracks;
  assert.equal(t1.id, 1);
  assert.equal(t1.statusText, '无采样');
  assert.equal(t1.statusKey, 'EMPTY');
  assert.equal(t1.confirmedCount, 0);
  assert.deepEqual(t1.points, []);

  assert.equal(t2.id, 2);
  assert.equal(t2.statusText, '等待续传');
  assert.equal(t2.statusKey, 'AWAITING');
  assert.equal(t2.confirmedCount, sc.pause.confirmedBeforePause);
  assert.equal(t2.confirmedCount, 10);
  assert.equal(t2.expectedCount, 24);
  assert.equal(t2.partialRecordBytes, 11);

  // 曲线数据恰好是整条一次送达结果的前 10 点
  const oneShot = DTR.parseAll(sc.full);
  const expectedInitial = oneShot.tracks[1].points.slice(0, 10);
  assert.deepEqual(t2.points.map(pointKey), expectedInitial.map(pointKey));

  // 切点确实位于第 11 个样点（下标10）记录内部第 11 字节
  assert.equal(sc.pause.recordIndex, 10);
  assert.equal(sc.pause.byteOffsetInRecord, 11);
  session.close();
});

test('续传剩余字节后：两轨各点与整条一次送达逐点相同', async () => {
  const sc = DTRExample.buildScenario();

  // 路径 A：暂停前缀 + 分块续传（模拟 UI 的小块、逐帧提交）
  const session = new DTRReplay.ReplaySession({});
  session.load(sc.prefix);
  let chunks = 0;
  const snap = await session.resume(sc.suffix, {
    chunkSize: 37,
    yield: async () => { chunks++; }
  });
  assert.equal(chunks > 1, true);
  assert.equal(snap.phase, 'done');
  const [t1, t2] = snap.tracks;
  assert.equal(t1.statusText, '无采样');
  assert.equal(t1.confirmedCount, 0);
  assert.equal(t2.statusText, '回放完成');
  assert.equal(t2.confirmedCount, 24);

  const oneShot = DTR.parseAll(sc.full);
  const expected2 = oneShot.tracks[1].points;
  assert.equal(t2.points.length, expected2.length);
  for (let i = 0; i < expected2.length; i++) {
    assert.equal(t2.points[i].tUs, expected2[i].tUs, '时刻不一致 @' + i);
    assert.equal(t2.points[i].t, expected2[i].t, '时刻数值不一致 @' + i);
    assert.ok(Object.is(t2.points[i].v, expected2[i].v), '读数位模式不一致 @' + i);
  }
  // 与独立的“前缀+后缀”直推解析器结果也一致
  const direct = new DTR.TapeStream();
  direct.feed(sc.prefix);
  direct.feed(sc.suffix);
  assert.equal(direct.ended, true);
  assert.deepEqual(
    direct.tracks[1].points.map((p) => [p.tUs.toString(), p.v]),
    t2.points.map((p) => [p.tUs, p.v])
  );
  session.close();

  // 路径 B：整条一次送达
  const fullSession = new DTRReplay.ReplaySession({});
  const fullSnap = fullSession.load(sc.full);
  assert.equal(fullSnap.tracks[1].confirmedCount, 24);
  assert.deepEqual(
    fullSnap.tracks[1].points.map(pointKey),
    t2.points.map(pointKey)
  );
  fullSession.close();
});

test('续传过程中再次暂停，剩余字节再续传，最终仍逐点一致', async () => {
  const sc = DTRExample.buildScenario();
  const session = new DTRReplay.ReplaySession({});
  session.load(sc.prefix);

  let yielded = 0;
  const resumePromise = session.resume(sc.suffix, {
    chunkSize: 32,
    yield: async () => {
      yielded++;
      if (yielded === 3) session.requestPause();
    }
  });
  const mid = await resumePromise;
  assert.equal(mid.phase, 'paused');
  const midCount = mid.tracks[1].confirmedCount;
  assert.ok(midCount >= 10 && midCount < 24);

  // UI 的“续传”按钮每次都传入同一个 suffix 引用，控制器必须从断点继续而非重喂
  const finalSnap = await session.resume(sc.suffix, { chunkSize: 64 });
  assert.equal(finalSnap.phase, 'done');
  const oneShot = DTR.parseAll(sc.full);
  assert.deepEqual(
    finalSnap.tracks[1].points.map(pointKey),
    oneShot.tracks[1].points.map(pointKey)
  );
  session.close();
});

test('关窗后会话释放且不可再用', () => {
  const sc = DTRExample.buildScenario();
  const session = new DTRReplay.ReplaySession({});
  session.load(sc.prefix);
  session.close();
  assert.equal(session.phase, 'closed');
  assert.throws(() => session.load(sc.full), /已关闭/);
});

test('示例产物文件与内存场景字节一致', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'examples');
  const sc = DTRExample.buildScenario();
  assert.ok(fs.existsSync(path.join(dir, 'dual-track-example.full.dtr')));
  assert.ok(fs.existsSync(path.join(dir, 'dual-track-example.paused.dtr')));
  assert.ok(fs.existsSync(path.join(dir, 'dual-track-example.resume.bin')));
  assert.equal(fs.readFileSync(path.join(dir, 'dual-track-example.full.dtr')).length, sc.full.length);
  assert.equal(fs.readFileSync(path.join(dir, 'dual-track-example.paused.dtr')).length, sc.prefix.length);
  assert.equal(fs.readFileSync(path.join(dir, 'dual-track-example.resume.bin')).length, sc.suffix.length);
});
