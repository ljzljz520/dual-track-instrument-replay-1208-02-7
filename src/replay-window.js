/*!
 * ReplaySession —— 双轨回放窗的环境无关控制器。
 * 浏览器 UI 与 Node 基准/测试共用同一套接收、暂停、续传与计时逻辑；
 * 渲染通过注入的 view.render(snapshot) 完成，因此“结束标记收齐 →
 * 最终状态可见”的计时路径在任何宿主中都一致。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(require('./dtr-core.js'));
  } else {
    global.DTRReplay = factory(global.DTRCore);
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this), function (DTRCore) {
  'use strict';

  const STATUS_TEXT = {
    IDLE: '空闲',
    RECEIVING: '接收中',
    AWAITING: '等待续传',
    EMPTY: '无采样',
    COMPLETE: '回放完成',
    ERROR: '校验错误',
    CLOSED: '已关闭'
  };

  function defaultNow() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  function defaultScheduleFrame(cb) {
    if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(cb);
    return setTimeout(function () { cb(defaultNow()); }, 0);
  }

  function clearFrameHandle(handle, scheduler) {
    if (handle === null || handle === undefined) return;
    if (typeof cancelAnimationFrame === 'function' && typeof handle === 'number' && scheduler === defaultScheduleFrame) {
      cancelAnimationFrame(handle);
    }
    if (typeof clearTimeout === 'function') clearTimeout(handle);
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
  }

  class ReplaySession {
    constructor(opts = {}) {
      this.now = opts.now || defaultNow;
      this.scheduleFrame = opts.scheduleFrame || defaultScheduleFrame;
      this.view = opts.view || null;
      this.onLog = opts.onLog || null;
      this.maxLog = opts.maxLog || 80;

      this.parser = new DTRCore.TapeStream({ onEvent: (e) => this._onParserEvent(e) });
      this.phase = 'idle'; // idle | receiving | paused | resuming | done | error | closed
      this.tapeName = '';
      this.scenarioMeta = null;
      this.logs = [];
      this.timings = { start: null, endMarker: null, commit: null, visible: null };
      this._frameHandle = null;
      this._visibleScheduled = false;
      this._visiblePromise = null;
      this._visibleResolve = null;
      this._pauseRequested = false;
      this._resumeSource = null;
      this._resumeOffset = 0;
      this._closed = false;
      this._lastSnapshot = null;
    }

    log(text, kind = 'info') {
      const entry = { seq: this.logs.length + 1, at: this.now(), text, kind };
      this.logs.push(entry);
      if (this.logs.length > this.maxLog) this.logs.splice(0, this.logs.length - this.maxLog);
      if (this.onLog) this.onLog(entry, this);
      return entry;
    }

    _onParserEvent(e) {
      if (e.type === 'tape-end') {
        this.timings.endMarker = this.now(); // 结束标记最后一字节被消费的瞬间
        this.log('结束标记 TEND 收齐，整带 CRC 校验通过', 'ok');
      } else if (e.type === 'track-end') {
        const t = e.track;
        if (t.status === 'empty') {
          this.log('轨道 ' + t.id + ' 结束标记收齐：采样点数为 0 → 无采样', 'ok');
        } else {
          this.log('轨道 ' + t.id + ' 结束标记收齐：已确认 ' + t.points.length + ' 个采样点，CRC 通过', 'ok');
        }
      } else if (e.type === 'error') {
        this.phase = 'error';
        this.log('接收错误：' + e.message, 'error');
      }
    }

    /** 打开一条试带字节（可以是完整带，也可以是停在样点中间的前缀）。 */
    load(bytes, meta = {}) {
      if (this._closed) throw new Error('会话已关闭');
      this.tapeName = meta.name || '试带';
      this.scenarioMeta = meta.scenario || null;
      this.timings = { start: this.now(), endMarker: null, commit: null, visible: null };
      this.phase = 'receiving';
      this.log('打开试带「' + this.tapeName + '」，共 ' + bytes.length + ' 字节，开始接收', 'info');
      this._feedAll(bytes, meta.chunkSize || 8192);
      this._settleAfterFeed();
      this._commit();
      return this.snapshot();
    }

    _feedAll(bytes, chunkSize) {
      for (let off = 0; off < bytes.length; off += chunkSize) {
        this.parser.feed(bytes.subarray(off, Math.min(bytes.length, off + chunkSize)));
        if (this.parser.phase === 'error' || this.parser.ended) break;
      }
    }

    _feed(chunk) {
      this.parser.feed(chunk);
      if (this.parser.phase === 'error') {
        this.phase = 'error';
      }
    }

    _settleAfterFeed() {
      if (this.parser.phase === 'error') {
        this.phase = 'error';
        return;
      }
      if (this.parser.ended) {
        this.phase = 'done';
        return;
      }
      // 字节流在某个样点记录中间结束且没有结束标记 → 等待续传
      this.phase = 'paused';
      for (const t of this.parser.tracks) {
        if (t.status === 'receiving') {
          if (t.points.length < t.expectedCount) {
            this.log('轨道 ' + t.id + ' 在第 ' + (t.points.length + 1) + ' 个样点的字节中间暂停：'
              + '已收全 ' + t.points.length + '/' + t.expectedCount + ' 点，当前样点已收 '
              + t.partialBytes + '/16 字节 → 等待续传', 'warn');
          }
        }
      }
    }

    requestPause() {
      if (this.phase === 'resuming') {
        this._pauseRequested = true;
        this.log('收到暂停请求，将在当前字节块边界停止', 'warn');
      } else if (this.phase === 'receiving') {
        this.phase = 'paused';
        this._commit();
      }
      return this.phase;
    }

    /**
     * 续传剩余字节。与首次打开走同一个 TapeStream，因此分块方式不影响结果。
     * opts: { chunkSize=64, yield: async () => void|null }
     * 可重复调用以支持“暂停 → 再续传”。
     */
    async resume(source, opts = {}) {
      if (this._closed) throw new Error('会话已关闭');
      if (this.phase !== 'paused' && this.phase !== 'resuming') {
        return this.snapshot();
      }
      if (source) {
        // 同一后缀源重复续传（如暂停后再次点击）时从上次偏移继续；
        // 传入新的源才从头开始。
        if (source !== this._resumeSource) {
          this._resumeSource = source;
          this._resumeOffset = 0;
        }
      }
      if (!this._resumeSource) return this.snapshot();

      const chunkSize = opts.chunkSize || 64;
      const yieldFn = opts.yield || null;
      this.phase = 'resuming';
      this._pauseRequested = false;
      this.log('开始续传剩余字节（' + (this._resumeSource.length - this._resumeOffset) + ' 字节）', 'info');
      this._commit();

      while (this._resumeOffset < this._resumeSource.length) {
        if (this._pauseRequested) {
          this._pauseRequested = false;
          this.phase = 'paused';
          this.log('已暂停：曲线保持在最后收全的采样点', 'warn');
          this._commit();
          return this.snapshot();
        }
        const end = Math.min(this._resumeSource.length, this._resumeOffset + chunkSize);
        this._feed(this._resumeSource.subarray(this._resumeOffset, end));
        this._resumeOffset = end;
        this._commit();
        if (this.parser.phase === 'error') break;
        if (yieldFn) await yieldFn();
      }

      if (this.parser.phase === 'error') {
        this.phase = 'error';
      } else if (this.parser.ended) {
        this.phase = 'done';
        this._resumeSource = null;
        this._resumeOffset = 0;
        this.log('续传完成：剩余字节全部到齐，两轨状态已定稿', 'ok');
      } else {
        this.phase = 'paused';
      }
      this._commit();
      return this.snapshot();
    }

    /** 同步喂入一块字节并立即提交（测试/特殊宿主使用）。 */
    feedNow(chunk) {
      if (this.phase === 'paused') this.phase = 'resuming';
      this._feed(chunk);
      this._settleAfterFeed();
      this._commit();
      return this.snapshot();
    }

    _trackView(t) {
      let statusKey;
      let statusText;
      if (this.phase === 'error' || this.parser.phase === 'error') {
        statusKey = 'ERROR'; statusText = STATUS_TEXT.ERROR;
      } else if (t.status === 'empty') {
        statusKey = 'EMPTY'; statusText = STATUS_TEXT.EMPTY;
      } else if (t.status === 'complete') {
        statusKey = 'COMPLETE'; statusText = STATUS_TEXT.COMPLETE;
      } else if (this.phase === 'paused' || this.phase === 'idle') {
        statusKey = 'AWAITING'; statusText = STATUS_TEXT.AWAITING;
      } else if (this.phase === 'closed') {
        statusKey = 'CLOSED'; statusText = STATUS_TEXT.CLOSED;
      } else {
        statusKey = 'RECEIVING'; statusText = STATUS_TEXT.RECEIVING;
      }

      const points = t.points.map((p) => ({ t: p.t, tUs: p.tUs.toString(), v: p.v }));
      let vMin = Infinity, vMax = -Infinity, last = null;
      for (const p of points) {
        if (p.v < vMin) vMin = p.v;
        if (p.v > vMax) vMax = p.v;
        last = p;
      }
      return {
        id: t.id,
        statusKey,
        statusText,
        parserStatus: t.status,
        expectedCount: t.expectedCount,
        confirmedCount: points.length,
        points,
        partialRecordBytes: t.partialBytes || 0,
        crcOk: t.crcOk,
        lastTimeUs: last ? last.t : null,
        lastReading: last ? last.v : null,
        readingMin: Number.isFinite(vMin) ? vMin : null,
        readingMax: Number.isFinite(vMax) ? vMax : null
      };
    }

    snapshot() {
      const snap = {
        phase: this.phase,
        tapeName: this.tapeName,
        bytesFed: this.parser.totalFed,
        ended: this.parser.ended,
        errorMessage: this.parser.errorMessage,
        timings: { ...this.timings },
        tracks: this.parser.tracks.map((t) => this._trackView(t)),
        logs: this.logs.slice(),
        canResume: this.phase === 'paused'
      };
      return snap;
    }

    _commit() {
      const snap = this.snapshot();
      this.timings.commit = this.now();
      if (this.view && typeof this.view.render === 'function') {
        this.view.render(snap);
      }
      if (this.timings.endMarker !== null && !this._visibleScheduled) {
        this._scheduleVisible();
      }
      return snap;
    }

    _scheduleVisible() {
      this._visibleScheduled = true;
      this._visiblePromise = new Promise((resolve) => {
        this._visibleResolve = resolve;
        this._frameHandle = this.scheduleFrame(() => {
          this.timings.visible = this.now();
          this._visibleScheduled = false;
          this._frameHandle = null;
          if (this.view && typeof this.view.onVisible === 'function') this.view.onVisible(this.timings, this);
          if (this._visibleResolve) this._visibleResolve({ ...this.timings });
          this._visibleResolve = null;
        });
      });
    }

    waitVisible() {
      if (this.timings.visible !== null && !this._visibleScheduled) return Promise.resolve({ ...this.timings });
      return this._visiblePromise || Promise.resolve({ ...this.timings });
    }

    /** 关窗：取消帧回调、销毁视图、释放引用。 */
    close() {
      if (this._closed) return;
      this._closed = true;
      this.phase = 'closed';
      if (this._frameHandle !== null) clearFrameHandle(this._frameHandle, this.scheduleFrame);
      this._frameHandle = null;
      this._visibleScheduled = false;
      if (this._visibleResolve) this._visibleResolve({ ...this.timings });
      this._visibleResolve = null;
      if (this.view && typeof this.view.destroy === 'function') {
        try { this.view.destroy(); } catch (_) { /* 视图销毁异常不影响会话释放 */ }
      }
      this.view = null;
      this._resumeSource = null;
      this.parser = null;
      this.logs = [];
    }
  }

  /**
   * 连续 open/close 基准：cycles 份 targetBytes 试带，每轮新建会话与真实视图。
   * 计时区间严格为“结束标记收齐 → 最终状态可见帧回调”。
   */
  async function runOpenCloseBenchmark(opts = {}) {
    const cycles = opts.cycles || 500;
    const targetBytes = opts.targetBytes || 65536;
    const seedBase = opts.seedBase || 1;
    const now = opts.now || defaultNow;
    const scheduleFrame = opts.scheduleFrame || defaultScheduleFrame;
    const createView = opts.createView || null;
    const buildTape = opts.buildTape || ((seed, size) => DTRCore.buildBenchTape(seed, size));

    const visibleLatencies = new Array(cycles);
    const commitLatencies = new Array(cycles);
    const cycleWall = new Array(cycles);
    const renderWall = new Array(cycles);

    for (let i = 0; i < cycles; i++) {
      const bytes = buildTape(seedBase + i, targetBytes);
      const view = createView ? createView(i) : null;
      const session = new ReplaySession({ now, scheduleFrame, view });
      const wall0 = now();
      session.load(bytes, { name: 'bench-' + i + '.dtr', chunkSize: 4096 });
      const commitAt = session.timings.commit;
      renderWall[i] = commitAt - session.timings.start;
      await session.waitVisible();
      const wall1 = now();
      visibleLatencies[i] = session.timings.visible - session.timings.endMarker;
      commitLatencies[i] = session.timings.commit - session.timings.endMarker;
      cycleWall[i] = wall1 - wall0;
      session.close();
      if (opts.onCycle) opts.onCycle(i, cycles, { visible: visibleLatencies[i], commit: commitLatencies[i] });
    }

    return {
      cycles,
      targetBytes,
      visible: DTRCore.summarizeLatencies(visibleLatencies),
      commit: DTRCore.summarizeLatencies(commitLatencies),
      renderOrCommit: DTRCore.summarizeLatencies(renderWall),
      cycleWall: DTRCore.summarizeLatencies(cycleWall)
    };
  }

  return {
    STATUS_TEXT,
    ReplaySession,
    runOpenCloseBenchmark,
    defaultNow,
    defaultScheduleFrame
  };
});
