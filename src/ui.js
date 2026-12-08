/*!
 * DTRUI —— 双轨仪表回放窗的 DOM/Canvas 视图与应用接线（仅浏览器宿主）。
 * 所有接收状态与样点数据均来自 ReplaySession 的 snapshot，视图不自行解析字节。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory(
      require('./dtr-core.js'),
      require('./example-tape.js'),
      require('./replay-window.js')
    );
  } else {
    global.DTRUI = factory(global.DTRCore, global.DTRExample, global.DTRReplay);
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this),
function (DTRCore, DTRExample, DTRReplay) {
  'use strict';

  const TABLE_ROW_CAP = 80;
  const CHANNEL_META = {
    1: { label: '轨道 1', channel: 'CH-A · 空载状态通道', color: '#6ea8fe', soft: 'rgba(110,168,254,0.16)' },
    2: { label: '轨道 2', channel: 'CH-B · 采样读数通道', color: '#2dd4bf', soft: 'rgba(45,212,191,0.16)' }
  };
  const STATUS_CLASS = {
    IDLE: 'st-idle',
    RECEIVING: 'st-receiving',
    AWAITING: 'st-awaiting',
    EMPTY: 'st-empty',
    COMPLETE: 'st-complete',
    ERROR: 'st-error',
    CLOSED: 'st-closed'
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function fmtReading(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return v.toFixed(6);
  }

  /** 创建一条轨道卡片（主窗口与基准窗口共用，保证基准测的是生产渲染路径）。 */
  function createTrackCard(trackId, opts = {}) {
    const meta = CHANNEL_META[trackId] || CHANNEL_META[1];
    const card = el('article', 'track-card');
    card.dataset.track = String(trackId);
    card.style.setProperty('--track-color', meta.color);

    const head = el('header', 'track-head');
    const titleWrap = el('div', 'track-title');
    titleWrap.appendChild(el('span', 'track-index', meta.label));
    titleWrap.appendChild(el('span', 'track-channel', opts.channel || meta.channel));
    const badge = el('span', 'status-badge st-idle');
    const dot = el('span', 'status-dot');
    const badgeText = el('span', 'status-text', DTRReplay.STATUS_TEXT.IDLE);
    badge.appendChild(dot);
    badge.appendChild(badgeText);
    head.appendChild(titleWrap);
    head.appendChild(badge);
    card.appendChild(head);

    const stats = el('div', 'track-stats');
    const statDefs = [
      ['confirmed', '已确认采样点', '0'],
      ['progress', '已收样点', '0 / 0'],
      ['lastt', '最后时刻', '—'],
      ['range', '读数范围', '—']
    ];
    const statNodes = {};
    for (const [key, label, value] of statDefs) {
      const stat = el('div', 'stat');
      stat.appendChild(el('label', null, label));
      const strong = el('strong', 'stat-value', value);
      stat.appendChild(strong);
      stats.appendChild(stat);
      statNodes[key] = strong;
    }
    card.appendChild(stats);

    const chartWrap = el('div', 'chart-wrap');
    const canvas = el('canvas', 'chart-canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', meta.label + '采样曲线');
    const emptyHint = el('div', 'chart-empty', '尚未打开试带');
    chartWrap.appendChild(canvas);
    chartWrap.appendChild(emptyHint);
    card.appendChild(chartWrap);

    const details = el('details', 'points-details');
    const summary = el('summary', 'points-summary', '采样点明细');
    details.appendChild(summary);
    const tableWrap = el('div', 'table-wrap');
    const table = el('table', 'points-table');
    const thead = el('thead');
    const headRow = el('tr');
    for (const h of ['#', '时刻 t (µs)', '时刻', '读数 v']) headRow.appendChild(el('th', null, h));
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = el('tbody');
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    const capNote = el('p', 'table-cap-note', '');
    tableWrap.appendChild(capNote);
    details.appendChild(tableWrap);
    card.appendChild(details);

    let lastTrack = null;
    let rafResize = 0;
    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (rafResize) cancelAnimationFrame(rafResize);
          rafResize = requestAnimationFrame(() => { rafResize = 0; if (lastTrack) draw(); });
        })
      : null;
    if (resizeObserver) resizeObserver.observe(chartWrap);

    function draw() {
      const state = lastTrack;
      if (!state) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const cssW = Math.max(80, chartWrap.clientWidth || 320);
      const cssH = Math.max(120, chartWrap.clientHeight || 240);
      const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
      const pw = Math.round(cssW * dpr), ph = Math.round(cssH * dpr);
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);

      const geom = DTRCore.computeChartGeometry(state.points, cssW, cssH);
      const c = meta.color;

      // 网格与坐标
      ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(148,163,184,0.14)';
      ctx.fillStyle = '#8b98ad';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (const tk of geom.ticksY) {
        ctx.beginPath();
        ctx.moveTo(geom.padL, tk.y);
        ctx.lineTo(cssW - geom.padR, tk.y);
        ctx.stroke();
        ctx.fillText(tk.value.toFixed(2), geom.padL - 8, tk.y);
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (const tk of geom.ticksX) {
        ctx.beginPath();
        ctx.moveTo(tk.x, geom.padT);
        ctx.lineTo(tk.x, cssH - geom.padB);
        ctx.strokeStyle = 'rgba(148,163,184,0.08)';
        ctx.stroke();
        ctx.strokeStyle = 'rgba(148,163,184,0.14)';
        ctx.fillText(DTRCore.formatTimeUs(Math.round(tk.value)), tk.x, cssH - geom.padB + 8);
      }
      // 坐标轴
      ctx.strokeStyle = 'rgba(148,163,184,0.35)';
      ctx.beginPath();
      ctx.moveTo(geom.padL, geom.padT);
      ctx.lineTo(geom.padL, cssH - geom.padB);
      ctx.lineTo(cssW - geom.padR, cssH - geom.padB);
      ctx.stroke();

      if (!geom.hasData) {
        return;
      }

      const pts = geom.path;
      // 曲线下面积
      const areaGrad = ctx.createLinearGradient(0, geom.padT, 0, cssH - geom.padB);
      areaGrad.addColorStop(0, meta.soft);
      areaGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.beginPath();
      ctx.moveTo(pts[0][0], cssH - geom.padB);
      for (const p of pts) ctx.lineTo(p[0], p[1]);
      ctx.lineTo(pts[pts.length - 1][0], cssH - geom.padB);
      ctx.closePath();
      ctx.fillStyle = areaGrad;
      ctx.fill();

      // 主线
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = 2;
      ctx.strokeStyle = c;
      if (state.points.length <= 500) { ctx.shadowColor = c; ctx.shadowBlur = 8; }
      ctx.stroke();
      ctx.shadowBlur = 0;

      // 样点
      if (state.points.length <= 120) {
        for (const p of pts) {
          ctx.beginPath();
          ctx.arc(p[0], p[1], 2.6, 0, Math.PI * 2);
          ctx.fillStyle = '#0b1220';
          ctx.fill();
          ctx.lineWidth = 1.4;
          ctx.strokeStyle = c;
          ctx.stroke();
        }
      }

      // 最后收全点（暂停时加琥珀标记）
      const last = pts[pts.length - 1];
      const awaiting = state.statusKey === 'AWAITING';
      if (awaiting) {
        ctx.beginPath();
        ctx.arc(last[0], last[1], 9, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(245,158,11,0.18)';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(last[0], last[1], 5.5, 0, Math.PI * 2);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.font = '11px ui-sans-serif, system-ui, sans-serif';
        ctx.fillStyle = '#fbbf24';
        ctx.textAlign = last[0] > cssW - 120 ? 'right' : 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillText('最后收全 #' + state.confirmedCount, last[0] + (last[0] > cssW - 120 ? -10 : 10), last[1] - 8);
      }
      ctx.beginPath();
      ctx.arc(last[0], last[1], 3.4, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = c;
      ctx.stroke();
    }

    function render(track) {
      lastTrack = track;
      badge.className = 'status-badge ' + (STATUS_CLASS[track.statusKey] || 'st-idle');
      badgeText.textContent = track.statusText;
      statNodes.confirmed.textContent = String(track.confirmedCount);
      statNodes.progress.textContent = track.confirmedCount + ' / ' + track.expectedCount;
      statNodes.lastt.textContent = track.lastTimeUs === null ? '—' : DTRCore.formatTimeUs(track.lastTimeUs);
      statNodes.range.textContent = track.readingMin === null ? '—'
        : fmtReading(track.readingMin) + ' ~ ' + fmtReading(track.readingMax);

      if (track.points.length === 0) {
        emptyHint.hidden = false;
        emptyHint.textContent = track.statusKey === 'EMPTY' ? '无采样'
          : track.statusKey === 'ERROR' ? '接收失败'
          : track.statusKey === 'AWAITING' ? '等待续传' : '尚未打开试带';
      } else {
        emptyHint.hidden = true;
      }

      // 明细表（只渲染最近 TABLE_ROW_CAP 行，完整数据经 snapshot/API 获取）
      const total = track.points.length;
      const start = Math.max(0, total - TABLE_ROW_CAP);
      const rows = [];
      for (let i = total - 1; i >= start; i--) {
        const p = track.points[i];
        const tr = el('tr');
        tr.appendChild(el('td', 'num', String(i + 1)));
        tr.appendChild(el('td', 'num mono', p.tUs));
        tr.appendChild(el('td', 'num', DTRCore.formatTimeUs(p.t)));
        tr.appendChild(el('td', 'num mono reading', fmtReading(p.v)));
        rows.push(tr);
      }
      tbody.replaceChildren.apply(tbody, rows);
      capNote.textContent = total > TABLE_ROW_CAP
        ? '共 ' + total + ' 个已确认采样点，下表显示最近 ' + TABLE_ROW_CAP + ' 点（完整数据见 window.DTRApp.getSnapshot()）'
        : '共 ' + total + ' 个已确认采样点';
      summary.textContent = '采样点明细（' + total + '）';

      draw();
    }

    function destroy() {
      if (resizeObserver) resizeObserver.disconnect();
      if (rafResize) cancelAnimationFrame(rafResize);
      card.remove();
    }

    return { el: card, render, destroy, canvas };
  }

  function mountApp() {
    const grid = document.getElementById('tracks-grid');
    const logList = document.getElementById('log-list');
    const tapeNameEl = document.getElementById('tape-name');
    const phasePill = document.getElementById('session-phase');
    const progressBar = document.getElementById('session-progress-bar');
    const progressText = document.getElementById('session-progress-text');
    const benchResult = document.getElementById('bench-result');
    const benchMount = document.getElementById('bench-mount');

    const btnExample = document.getElementById('btn-open-example');
    const btnFile = document.getElementById('btn-open-file');
    const fileInput = document.getElementById('file-input');
    const btnPause = document.getElementById('btn-pause');
    const btnResume = document.getElementById('btn-resume');
    const btnClose = document.getElementById('btn-close');
    const btnBench = document.getElementById('btn-bench');
    const btnClearLog = document.getElementById('btn-clear-log');
    const dropHint = document.getElementById('drop-hint');

    const cards = [createTrackCard(1), createTrackCard(2)];
    grid.appendChild(cards[0].el);
    grid.appendChild(cards[1].el);

    let session = null;
    let scenario = null;
    let expectedBytes = 0;
    let lastSnap = null;
    let benchRunning = false;

    const PHASE_TEXT = {
      idle: '未打开', receiving: '接收中', paused: '已暂停 · 等待续传',
      resuming: '续传中', done: '接收完成', error: '接收错误', closed: '已关闭'
    };

    function renderLog(snap) {
      const entries = snap.logs || [];
      const frag = document.createDocumentFragment();
      for (const e of entries.slice(-60)) {
        const li = el('li', 'log-entry log-' + (e.kind || 'info'));
        const seq = el('span', 'log-seq', '#' + e.seq);
        const text = el('span', 'log-text', e.text);
        li.appendChild(seq);
        li.appendChild(text);
        frag.appendChild(li);
      }
      logList.replaceChildren(frag);
      logList.scrollTop = logList.scrollHeight;
    }

    function errorTrack(id, message) {
      return {
        id, statusKey: 'ERROR', statusText: DTRReplay.STATUS_TEXT.ERROR, parserStatus: 'error',
        expectedCount: 0, confirmedCount: 0, points: [], partialRecordBytes: 0, crcOk: false,
        lastTimeUs: null, lastReading: null, readingMin: null, readingMax: null, errorMessage: message
      };
    }

    function renderApp(snap) {
      lastSnap = snap;
      for (let i = 0; i < cards.length; i++) {
        cards[i].render(snap.tracks[i] || errorTrack(i + 1, snap.errorMessage));
      }
      tapeNameEl.textContent = snap.tapeName || '未打开试带';
      phasePill.textContent = PHASE_TEXT[snap.phase] || snap.phase;
      phasePill.className = 'phase-pill phase-' + snap.phase;

      const pct = expectedBytes > 0 ? Math.min(100, (snap.bytesFed / expectedBytes) * 100) : (snap.ended ? 100 : 0);
      progressBar.style.width = pct.toFixed(1) + '%';
      progressText.textContent = snap.bytesFed + ' / ' + expectedBytes + ' B（' + pct.toFixed(0) + '%）';

      renderLog(snap);

      const hasSuffix = !!(scenario && session && session.phase === 'paused');
      btnPause.disabled = !(session && session.phase === 'resuming');
      btnResume.disabled = !hasSuffix;
      btnClose.disabled = !session || session.phase === 'closed';
      btnExample.disabled = false;
      btnFile.disabled = false;
    }

    const appView = {
      render(snap) { renderApp(snap); },
      onVisible() { /* 计时由 session.timings 记录 */ }
    };

    function openExample() {
      if (session) { try { session.close(); } catch (_) {} }
      scenario = DTRExample.buildScenario();
      expectedBytes = scenario.full.length;
      session = new DTRReplay.ReplaySession({
        view: appView,
        now: () => performance.now(),
        scheduleFrame: (cb) => requestAnimationFrame(cb)
      });
      const snap = session.load(scenario.prefix, { name: '示例试带 · 双轨（DTRTAPE1）' });
      // load 已同步渲染出“无采样 / 等待续传”的初始状态
      return snap;
    }

    async function resumeExample() {
      if (!session || !scenario) return lastSnap;
      btnResume.disabled = true;
      const rafYield = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
      const snap = await session.resume(scenario.suffix, { chunkSize: 64, yield: rafYield });
      return snap;
    }

    function pauseCurrent() {
      if (session) session.requestPause();
    }

    function openBytes(bytes, name) {
      if (session) { try { session.close(); } catch (_) {} }
      scenario = null; // 外部文件没有内置剩余字节
      expectedBytes = bytes.length;
      session = new DTRReplay.ReplaySession({
        view: appView,
        now: () => performance.now(),
        scheduleFrame: (cb) => requestAnimationFrame(cb)
      });
      return session.load(bytes, { name: name || '外部试带 .dtr' });
    }

    function closeWindow() {
      if (session) { session.close(); session = null; }
      scenario = null;
      expectedBytes = 0;
      const idleSnap = {
        phase: 'idle', tapeName: '', bytesFed: 0, ended: false, errorMessage: null,
        timings: {}, tracks: [idleTrack(1), idleTrack(2)], logs: [{ seq: 1, kind: 'info', text: '回放窗已关闭，可重新打开示例试带。' }],
        canResume: false
      };
      renderApp(idleSnap);
      return idleSnap;
    }

    function idleTrack(id) {
      return {
        id, statusKey: 'IDLE', statusText: DTRReplay.STATUS_TEXT.IDLE, parserStatus: 'receiving',
        expectedCount: 0, confirmedCount: 0, points: [], partialRecordBytes: 0, crcOk: false,
        lastTimeUs: null, lastReading: null, readingMin: null, readingMax: null
      };
    }

    async function runBenchmark(opts = {}) {
      if (benchRunning) return null;
      benchRunning = true;
      btnBench.disabled = true;
      const cycles = opts.cycles || 500;
      const targetBytes = opts.targetBytes || 65536;
      benchResult.className = 'bench-result bench-running';
      benchResult.textContent = '性能自检进行中：0 / ' + cycles + ' …';

      const benchWindows = [];
      const createView = () => {
        const root = el('div', 'bench-window');
        const c1 = createTrackCard(1, { channel: 'BENCH-A' });
        const c2 = createTrackCard(2, { channel: 'BENCH-B' });
        root.appendChild(c1.el);
        root.appendChild(c2.el);
        benchMount.appendChild(root);
        const win = {
          render(snap) { snap.tracks.forEach((t, i) => (i === 0 ? c1 : c2).render(t)); },
          destroy() { c1.destroy(); c2.destroy(); root.remove(); }
        };
        benchWindows.push(win);
        return win;
      };

      try {
        const result = await DTRReplay.runOpenCloseBenchmark({
          cycles, targetBytes,
          now: () => performance.now(),
          scheduleFrame: (cb) => requestAnimationFrame(cb),
          createView,
          buildTape: (seed, size) => DTRCore.buildBenchTape(seed, size),
          onCycle: (i) => {
            if (i % 50 === 0 || i === cycles - 1) {
              benchResult.textContent = '性能自检进行中：' + (i + 1) + ' / ' + cycles + ' …';
            }
          }
        });
        const pass = result.visible.p95 < 65;
        benchResult.className = 'bench-result ' + (pass ? 'bench-pass' : 'bench-fail');
        benchResult.textContent =
          '500×64KiB 开关基准：结束标记→可见 P95 = ' + result.visible.p95.toFixed(2) + ' ms'
          + '（P50 ' + result.visible.p50.toFixed(2) + ' / Max ' + result.visible.max.toFixed(2)
          + '），提交 P95 ' + result.commit.p95.toFixed(2) + ' ms —— 阈值 65 ms：' + (pass ? '通过' : '未通过');
        result.pass = pass;
        if (globalThis.performance && performance.memory) {
          result.jsHeapUsedBytes = performance.memory.usedJSHeapSize;
        }
        return result;
      } catch (err) {
        benchResult.className = 'bench-result bench-fail';
        benchResult.textContent = '性能自检失败：' + (err && err.message ? err.message : String(err));
        throw err;
      } finally {
        benchRunning = false;
        btnBench.disabled = false;
        benchWindows.forEach((w) => { try { w.destroy(); } catch (_) {} });
      }
    }

    // ---- 控件事件 -------------------------------------------------------
    btnExample.addEventListener('click', () => { openExample(); });
    btnFile.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try { openBytes(new Uint8Array(reader.result), file.name); }
        catch (err) { alert('试带打开失败：' + (err.message || err)); }
      };
      reader.onerror = () => alert('文件读取失败');
      reader.readAsArrayBuffer(file);
      fileInput.value = '';
    });
    btnResume.addEventListener('click', () => { resumeExample(); });
    btnPause.addEventListener('click', () => pauseCurrent());
    btnClose.addEventListener('click', () => closeWindow());
    btnBench.addEventListener('click', () => { runBenchmark().catch(() => {}); });
    btnClearLog.addEventListener('click', () => {
      if (session) { session.logs = []; renderLog({ logs: [] }); }
      else logList.replaceChildren();
    });

    let dragDepth = 0;
    document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; dropHint.classList.add('drag-over'); });
    document.addEventListener('dragover', (e) => e.preventDefault());
    document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropHint.classList.remove('drag-over'); });
    document.addEventListener('drop', (e) => {
      e.preventDefault(); dragDepth = 0; dropHint.classList.remove('drag-over');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => { try { openBytes(new Uint8Array(reader.result), file.name); } catch (err) { alert('试带打开失败：' + (err.message || err)); } };
      reader.readAsArrayBuffer(file);
    });

    // ---- 对外自动化接口（Playwright / 外部校验可直接调用）---------------
    const api = {
      version: '1.0.0',
      openExample,
      resume: resumeExample,
      pause: pauseCurrent,
      openFileBytes: openBytes,
      closeWindow,
      runBenchmark,
      getSnapshot: () => lastSnap,
      getSession: () => session,
      getExampleInfo: () => {
        const sc = scenario || DTRExample.buildScenario();
        return {
          seed: sc.seed, pauseCut: sc.pauseCut, pause: sc.pause,
          fullBytes: sc.full.length, prefixBytes: sc.prefix.length, suffixBytes: sc.suffix.length
        };
      },
      getExampleFullBase64: () => DTRExample.bytesToBase64(scenario ? scenario.full : DTRExample.buildScenario().full),
      getExamplePrefixBase64: () => DTRExample.bytesToBase64(scenario ? scenario.prefix : DTRExample.buildScenario().prefix),
      getExampleSuffixBase64: () => DTRExample.bytesToBase64(scenario ? scenario.suffix : DTRExample.buildScenario().suffix),
      core: DTRCore,
      replay: DTRReplay,
      example: DTRExample
    };
    globalThis.DTRApp = api;

    // 打开页面即载入示例试带，直接呈现两种规定状态；
    // ?autostart=0 时停在空窗态，便于外部从“打开前”测量内存/驱动流程。
    const search = (globalThis.location && globalThis.location.search) || '';
    if (!/[?&]autostart=0(?:&|$)/.test(search)) openExample();
    return api;
  }

  return { mountApp, createTrackCard };
});
