#!/usr/bin/env node
/*!
 * 生成 examples/ 下的示例试带产物：
 *   dual-track-example.full.dtr    整条一次送达的完整双轨试带
 *   dual-track-example.paused.dtr 打开示例时实际载入的暂停前缀（轨2停在样点字节中间）
 *   dual-track-example.resume.bin  暂停后到齐的剩余字节
 *   example-manifest.json          切点与期望点数（供外部校验脚本使用）
 *   tape-64k-sample.dtr            一份精确 64KiB 的双轨基准试带
 */
const fs = require('fs');
const path = require('path');
const DTRCore = require('../src/dtr-core.js');
const DTRExample = require('../src/example-tape.js');

const outDir = path.join(__dirname, '..', 'examples');
fs.mkdirSync(outDir, { recursive: true });

const scenario = DTRExample.buildScenario();

function write(name, bytes) {
  const p = path.join(outDir, name);
  fs.writeFileSync(p, Buffer.from(bytes));
  console.log('written', name, bytes.length, 'bytes');
}

write('dual-track-example.full.dtr', scenario.full);
write('dual-track-example.paused.dtr', scenario.prefix);
write('dual-track-example.resume.bin', scenario.suffix);

const bench = DTRCore.buildBenchTape(0x5EED, 65536);
write('tape-64k-sample.dtr', bench);

const fullParse = DTRCore.parseAll(scenario.full);
const pausedParse = DTRCore.parseAll(scenario.prefix);
const resumed = new DTRCore.TapeStream();
resumed.feed(scenario.prefix);
resumed.feed(scenario.suffix);
const manifest = {
  format: 'DTRTAPE1',
  generatedAt: new Date(0).toISOString(),
  scenarioSeed: scenario.seed,
  files: {
    full: 'dual-track-example.full.dtr',
    pausedPrefix: 'dual-track-example.paused.dtr',
    resumeSuffix: 'dual-track-example.resume.bin',
    bench64k: 'tape-64k-sample.dtr'
  },
  pauseCut: scenario.pauseCut,
  pause: scenario.pause,
  sizes: {
    fullBytes: scenario.full.length,
    prefixBytes: scenario.prefix.length,
    suffixBytes: scenario.suffix.length,
    bench64kBytes: bench.length
  },
  expected: {
    track1: {
      id: 1,
      statusText: '无采样',
      sampleCount: 0,
      points: []
    },
    track2: {
      id: 2,
      initialStatusText: '等待续传',
      initialConfirmedPoints: scenario.pause.confirmedBeforePause,
      finalStatusText: '回放完成',
      sampleCount: scenario.track2SampleCount,
      points: fullParse.tracks[1].points
    }
  },
  pausedPrefixParsed: {
    track1Status: pausedParse.tracks[0] && pausedParse.tracks[0].status,
    track1Count: pausedParse.tracks[0] ? pausedParse.tracks[0].points.length : null,
    track2Count: pausedParse.tracks[1] ? pausedParse.tracks[1].points.length : null,
    track2PartialBytes: pausedParse.tracks[1] ? pausedParse.tracks[1].partialBytes || null : null
  },
  resumeStreamOk: resumed.ended
};
fs.writeFileSync(path.join(outDir, 'example-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('written example-manifest.json');
console.log('pause cut =', scenario.pauseCut, '| track2 initial points =',
  manifest.pausedPrefixParsed.track2Count, '| resumed ended =', resumed.ended);
