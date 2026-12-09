/*!
 * CrewUI —— 班组工时复核页的 DOM 视图与接线（仅浏览器宿主）。
 * 所有判定数据来自 CrewReview.buildTimesheet / CrewReviewService；
 * 视图只负责并排时间轴、工时单、待核列表与补签/自检交互。
 * 对外自动化接口：window.CrewApp。
 */
(function (global, factory) {
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    global.CrewUI = factory();
  }
})(typeof self !== 'undefined' ? self : (typeof globalThis !== 'undefined' ? globalThis : this),
function () {
  'use strict';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function mountCrewApp() {
    const Review = globalThis.CrewReview;
    const Data = globalThis.CrewData;
    const DEFAULT_DATE = Review.constants.DEFAULT_DATE;

    const dateInput = document.getElementById('crew-date');
    const btnReview = document.getElementById('btn-crew-review');
    const btnConcurrency = document.getElementById('btn-crew-concurrency');
    const btnScale = document.getElementById('btn-crew-scale');
    const perfResult = document.getElementById('crew-perf-result');
    const tableBody = document.getElementById('crew-tbody');
    const tableNote = document.getElementById('crew-table-note');
    const unresolvedList = document.getElementById('crew-unresolved');
    const ruler = document.getElementById('tl-ruler');
    const laneDoor = document.getElementById('tl-track-door');
    const laneG1 = document.getElementById('tl-track-g1');
    const laneG2 = document.getElementById('tl-track-g2');
    const laneSign = document.getElementById('tl-track-sign');
    const laneTrk1 = document.getElementById('tl-track-trk1');
    const laneTrk2 = document.getElementById('tl-track-trk2');

    const service = new Review.CrewReviewService({
      createDataset: (date, q) => Data.buildCrewDay({
        date: date || DEFAULT_DATE,
        sampleCount: q && q.sampleCount ? q.sampleCount : undefined
      })
    });

    let lastTimesheet = null;
    let selectedShiftId = null;
    let lastChanged = [];
    const rowEls = new Map();   // shiftId -> 主行 tr
    const detailEls = new Map(); // shiftId -> 明细 tr
    let busy = false;

    const currentDate = () => (dateInput && dateInput.value) || DEFAULT_DATE;
    const pctOf = (ts, ms) => ((ms - ts.dayStartMs) / (ts.dayEndMs - ts.dayStartMs)) * 100;
    const clock = (ms) => Review.formatClock(ms);

    function setPerf(text, kind) {
      perfResult.textContent = text;
      perfResult.className = 'crew-stat-value crew-perf' + (kind ? ' perf-' + kind : '');
    }

    // ---- 汇总 -------------------------------------------------------------
    function renderSummary(ts) {
      const s = ts.summary;
      const setStat = (key, value) => {
        const node = document.querySelector('[data-stat="' + key + '"]');
        if (node) node.textContent = String(value);
      };
      setStat('shifts', s.shiftCount + ' / 24');
      setStat('confirmed', s.confirmedCount);
      setStat('pending', s.pendingCount);
      setStat('late', s.lateSignCount + (s.lateSigns.length ? '（' + s.lateSigns[0].lateMs + 'ms）' : ''));
      setStat('unresolved', s.unresolvedCount);
      setStat('pendingMin', s.totalPendingMinutes);
    }

    // ---- 时间轴标尺 -------------------------------------------------------
    function renderRuler(ts) {
      ruler.replaceChildren();
      for (let h = 0; h <= 24; h++) {
        const tick = el('div', 'tl-tick' + (h === 24 ? ' tl-tick-end' : ''));
        tick.style.left = (h / 24 * 100) + '%';
        tick.appendChild(el('span', 'tl-tick-label', String(h).padStart(2, '0') + ':00'));
        ruler.appendChild(tick);
      }
      // 班次列背景网格
      for (const r of ts.rows) {
        const col = el('div', 'tl-hour-col' + (r.index % 2 ? ' alt' : ''));
        col.style.left = pctOf(ts, r.planStartMs) + '%';
        col.style.width = (100 / 24) + '%';
        ruler.appendChild(col);
      }
    }

    function markShift(node, shiftId) {
      node.dataset.shift = shiftId;
      node.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectShift(shiftId);
      });
    }

    // ---- 并排时间轴 -------------------------------------------------------
    function renderTimeline(ts) {
      [laneDoor, laneG1, laneG2, laneSign, laneTrk1, laneTrk2].forEach((lane) => lane.replaceChildren());

      for (const r of ts.rows) {
        // 门牌
        if (r.door) {
          const m = el('button', 'tl-mark tl-door');
          m.type = 'button';
          m.style.left = pctOf(ts, r.planStartMs + r.door.offsetMs) + '%';
          m.textContent = r.door.doorplate.replace('MP-', '');
          m.title = r.id + ' ' + r.door.doorplate + ' 门牌打卡 ' + r.door.clock;
          m.setAttribute('aria-label', m.title);
          markShift(m, r.id);
          laneDoor.appendChild(m);
        }

        // 两组上台/退场
        for (const g of ['G1', 'G2']) {
          const lane = g === 'G1' ? laneG1 : laneG2;
          const refs = r.groups[g] || {};
          if (refs.enter) {
            const m = el('button', 'tl-mark tl-enter');
            m.type = 'button';
            m.style.left = pctOf(ts, refs.enter.t) + '%';
            m.textContent = '上';
            m.title = r.id + ' ' + g + ' 上台打卡 ' + clock(refs.enter.t);
            markShift(m, r.id);
            lane.appendChild(m);
          }
          if (refs.exit) {
            const early = r.findings.some((f) => f.kind === 'actual-exit');
            const m = el('button', 'tl-mark tl-exit' + (early ? ' tl-exit-early' : ''));
            m.type = 'button';
            m.style.left = pctOf(ts, refs.exit.t) + '%';
            m.textContent = early ? '退·早' : '退';
            m.title = r.id + ' ' + g + ' 退场打卡 ' + clock(refs.exit.t) + (early ? '（实际退场段）' : '');
            markShift(m, r.id);
            lane.appendChild(m);
          }
        }

        // 交班签
        if (r.handover) {
          const late = r.handover.late;
          const m = el('button', 'tl-mark tl-sign' + (late ? ' tl-late' : ''));
          m.type = 'button';
          m.style.left = pctOf(ts, r.planEndMs + r.handover.offsetMs) + '%';
          m.textContent = late ? '签·迟' + (r.handover.lateMs / 1000) + 's' : '签';
          m.dataset.lateMs = late ? String(r.handover.lateMs) : '0';
          m.title = r.id + ' 交班签 ' + r.handover.clock
            + (late ? '（迟到 ' + r.handover.lateMs + 'ms，仍对回本班）' : '')
            + (r.handover.signer ? ' · ' + r.handover.signer : '');
          markShift(m, r.id);
          laneSign.appendChild(m);
        } else {
          const miss = el('span', 'tl-mark tl-missing-sign');
          miss.style.left = pctOf(ts, r.planEndMs) + '%';
          miss.textContent = '缺签';
          miss.dataset.missingSign = r.id;
          miss.title = r.id + ' 缺少交班签：班末窗口定位为缺凭据段，可补签';
          markShift(miss, r.id);
          laneSign.appendChild(miss);
        }

        // TRK1 班格 + 空台带
        const cell1 = el('div', 'tl-band tl-trk1-cell');
        cell1.style.left = pctOf(ts, r.planStartMs) + '%';
        cell1.style.width = (100 / 24) + '%';
        const empty = r.segments.find((s) => s.kind === 'empty-stage');
        if (empty) {
          cell1.classList.add('band-empty');
          cell1.textContent = '确认空台';
          cell1.title = r.id + ' TRK1 全 ' + (r.dtr.track1 ? r.dtr.track1.count : 0) + ' 个状态样点为 0，CRC 通过';
        } else if (r.dtr.track1) {
          cell1.title = r.id + ' TRK1 状态样点 ' + r.dtr.track1.count + ' 个，CRC ' + (r.dtr.track1.crcOk ? '通过' : '失败');
        }
        markShift(cell1, r.id);
        laneTrk1.appendChild(cell1);

        // TRK2 班格
        const cell2 = el('div', 'tl-band tl-trk2-cell');
        cell2.style.left = pctOf(ts, r.planStartMs) + '%';
        cell2.style.width = (100 / 24) + '%';
        if (r.dtr.track2) {
          cell2.title = r.id + ' TRK2 采样 ' + r.dtr.track2.count + ' 点，CRC ' + (r.dtr.track2.crcOk ? '通过' : '失败')
            + (r.dtr.track2.maxGapUs > 1e6 ? '，最大空洞 ' + (r.dtr.track2.maxGapUs / 6e7).toFixed(2) + ' 分钟' : '');
        }
        markShift(cell2, r.id);
        laneTrk2.appendChild(cell2);
      }

      // 传输暂停带（精确区间）覆盖在 TRK2 轨道上
      for (const r of ts.rows) {
        for (const seg of r.segments) {
          if (seg.kind === 'transmission-pause') {
            const band = el('div', 'tl-gap-band band-pause');
            band.style.left = pctOf(ts, seg.startMs) + '%';
            band.style.width = Math.max(0.4, ((seg.endMs - seg.startMs) / (ts.dayEndMs - ts.dayStartMs)) * 100) + '%';
            band.title = seg.detail;
            band.appendChild(el('span', 'tl-gap-label', '传输暂停 ' + seg.minutes + 'm'));
            markShift(band, r.id);
            laneTrk2.appendChild(band);
          }
        }
      }
    }

    // ---- 工时单表 ---------------------------------------------------------
    function chip(cls, text, title) {
      const c = el('span', 'ev-chip ' + cls, text);
      if (title) c.title = title;
      return c;
    }

    function buildRow(r) {
      const tr = el('tr', 'crew-row status-' + r.statusKey.toLowerCase());
      tr.dataset.shift = r.id;
      tr.tabIndex = 0;
      tr.setAttribute('aria-label', r.id + ' ' + r.title + ' ' + r.statusText);

      // 班次
      const tdId = el('td', 'cell-shift');
      tdId.appendChild(el('strong', 'shift-id', r.id));
      tdId.appendChild(el('span', 'shift-code', r.code));
      const btnDetail = el('button', 'btn btn-tiny btn-detail', '明细');
      btnDetail.type = 'button';
      btnDetail.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleDetail(r.id);
      });
      tdId.appendChild(btnDetail);
      tr.appendChild(tdId);

      // 时间窗
      const tdWin = el('td', 'cell-window');
      tdWin.appendChild(el('div', 'mono', r.planStartClock + ' – ' + r.planEndClock));
      tdWin.appendChild(el('small', null, '计划 ' + r.plannedMin + ' 分钟'));
      tr.appendChild(tdWin);

      // 门牌
      const tdDoor = el('td', 'cell-door');
      if (r.door) {
        tdDoor.appendChild(chip('ev-door', r.door.doorplate + ' · ' + r.door.clock,
          '与 ' + r.id + ' 门牌键一对一匹配，偏差 ' + r.door.offsetMs + 'ms（' + r.door.reader + '）'));
      } else {
        tdDoor.appendChild(chip('ev-missing', '未对回门牌'));
      }
      tr.appendChild(tdDoor);

      // 两组
      for (const g of ['G1', 'G2']) {
        const td = el('td', 'cell-groups');
        const refs = r.groups[g] || {};
        const line1 = el('div', 'ev-line');
        line1.appendChild(el('span', 'ev-group-tag', g));
        if (refs.enter) line1.appendChild(chip('ev-enter', '上台 ' + clock(refs.enter.t), '上台打卡 ' + clock(refs.enter.t)));
        else line1.appendChild(chip('ev-missing', '无上台'));
        td.appendChild(line1);
        const line2 = el('div', 'ev-line');
        line2.appendChild(el('span', 'ev-group-tag', g));
        if (refs.exit) {
          const early = r.findings.some((f) => f.kind === 'actual-exit');
          line2.appendChild(chip('ev-exit' + (early ? ' ev-exit-early' : ''),
            '退场 ' + clock(refs.exit.t), '退场打卡 ' + clock(refs.exit.t) + (early ? '；早于班末 ≥5 分钟 → 实际退场' : '')));
        } else line2.appendChild(chip('ev-missing', '无退场'));
        td.appendChild(line2);
        tr.appendChild(td);
      }

      // 交班签
      const tdSign = el('td', 'cell-sign');
      if (r.handover) {
        const cls = 'ev-sign' + (r.handover.late ? ' ev-sign-late' : '') + (r.handover.supplemental ? ' ev-sign-supp' : '');
        const c = chip(cls, '交班 ' + r.handover.clock,
          r.handover.signer ? '签署人 ' + r.handover.signer : '交班签');
        tdSign.appendChild(c);
        if (r.handover.late) tdSign.appendChild(el('em', 'late-tag', '迟到 ' + (r.handover.lateMs / 1000) + ' 秒'));
        if (r.handover.supplemental) tdSign.appendChild(el('em', 'supp-tag', '补签'));
      } else {
        tdSign.appendChild(chip('ev-missing', '无交班签'));
      }
      tr.appendChild(tdSign);

      // 双轨
      const tdDtr = el('td', 'cell-dtr mono');
      if (r.dtr.track1) {
        const empty = r.dtr.track1.count > 0 && r.dtr.track1.zeroCount === r.dtr.track1.count;
        tdDtr.appendChild(el('div', null, 'TRK1 ' + r.dtr.track1.count + ' 点' + (empty ? ' · 全0' : '') + (r.dtr.track1.crcOk ? ' · CRC✓' : ' · CRC?')));
      }
      if (r.dtr.track2) {
        tdDtr.appendChild(el('div', null, 'TRK2 ' + r.dtr.track2.count + ' 点' + (r.dtr.track2.maxGapUs > 1e6 ? ' · 空洞' + (r.dtr.track2.maxGapUs / 6e7).toFixed(1) + '分' : '') + (r.dtr.track2.crcOk ? ' · CRC✓' : '')));
      }
      tr.appendChild(tdDtr);

      // 工时
      const tdHours = el('td', 'cell-hours');
      tdHours.appendChild(el('strong', 'hours-value', String(r.workMinutes)));
      tdHours.appendChild(document.createTextNode(' 分'));
      if (r.pendingMinutes > 0) tdHours.appendChild(el('span', 'pending-min', '待核 ' + r.pendingMinutes + ' 分'));
      if (r.explainedMinutes > 0) tdHours.appendChild(el('span', 'explained-min', '已裁定 ' + r.explainedMinutes + ' 分'));
      tr.appendChild(tdHours);

      // 状态
      const tdStatus = el('td', 'cell-status');
      const badge = el('span', 'crew-badge badge-' + r.statusKey.toLowerCase(), r.statusText);
      tdStatus.appendChild(badge);
      tr.appendChild(tdStatus);

      // 段分类 + 补签
      const tdSeg = el('td', 'cell-segments');
      for (const seg of r.segments) {
        const c = el('span', 'seg-chip seg-' + seg.kind, seg.label + ' ' + seg.minutes + 'm');
        c.title = seg.detail || seg.label;
        tdSeg.appendChild(c);
      }
      if (r.segments.length === 0) tdSeg.appendChild(el('span', 'seg-none', '凭据覆盖完整'));
      if (r.segments.some((s) => s.kind === 'missing-credential')) {
        const btn = el('button', 'btn btn-tiny btn-supplement', '补签 ' + r.id);
        btn.type = 'button';
        btn.dataset.shift = r.id;
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          doSupplement(r.id);
        });
        tdSeg.appendChild(btn);
      }
      tr.appendChild(tdSeg);
      tr.addEventListener('click', () => selectShift(r.id));

      // 明细行
      const detail = el('tr', 'crew-detail-row');
      detail.id = 'detail-' + r.id;
      detail.hidden = true;
      const detailTd = el('td', 'crew-detail-cell');
      detailTd.colSpan = 10;
      const list = el('ul', 'segment-detail-list');
      if (r.segments.length === 0) {
        list.appendChild(el('li', null, '本班四类来源凭据齐全，时间轴连续，无缺凭据段。'));
      }
      for (const seg of r.segments) {
        const li = el('li', 'segment-detail seg-detail-' + seg.kind);
        li.appendChild(el('span', 'seg-detail-label', seg.label));
        li.appendChild(el('span', 'seg-detail-time', Review.formatClock(seg.startMs) + ' – ' + Review.formatClock(seg.endMs) + '（' + seg.minutes + ' 分钟）'));
        li.appendChild(el('span', 'seg-detail-text', seg.detail || ''));
        if (seg.evidenceIds && seg.evidenceIds.length) {
          li.appendChild(el('span', 'seg-detail-ev', '凭据：' + seg.evidenceIds.join('、')));
        }
        list.appendChild(li);
      }
      detailTd.appendChild(list);
      detail.appendChild(detailTd);

      rowEls.set(r.id, tr);
      detailEls.set(r.id, detail);
      return { tr, detail };
    }

    function renderTable(ts) {
      tableBody.replaceChildren();
      rowEls.clear();
      detailEls.clear();
      const frag = document.createDocumentFragment();
      for (const r of ts.rows) {
        const built = buildRow(r);
        frag.appendChild(built.tr);
        frag.appendChild(built.detail);
      }
      tableBody.appendChild(frag);
    }

    function toggleDetail(shiftId) {
      const d = detailEls.get(shiftId);
      if (d) d.hidden = !d.hidden;
    }

    function renderUnresolved(ts) {
      unresolvedList.replaceChildren();
      if (!ts.unresolved.length) {
        unresolvedList.appendChild(el('li', 'unresolved-empty', '没有未归属证据。'));
        return;
      }
      for (const u of ts.unresolved) {
        const li = el('li', 'unresolved-item unresolved-' + (u.reason || 'unknown').toLowerCase());
        const head = el('div', 'unresolved-head');
        head.appendChild(el('strong', 'unresolved-id', u.eventId || '未知事件'));
        head.appendChild(el('span', 'unresolved-reason', u.reason));
        head.appendChild(el('span', 'unresolved-clock', u.clock || '未知时间'));
        li.appendChild(head);
        li.appendChild(el('p', 'unresolved-text', u.text + (u.doorplate ? '（门牌 ' + u.doorplate + '）' : '') + '。系统不会把它计入任何相邻班次。'));
        unresolvedList.appendChild(li);
      }
    }

    function renderAll(ts) {
      lastTimesheet = ts;
      renderRuler(ts);
      renderTimeline(ts);
      renderTable(ts);
      renderUnresolved(ts);
      renderSummary(ts);
      if (selectedShiftId) selectShift(selectedShiftId, true);
      tableNote.textContent = '首表生成耗时 ' + ts.generatedMs.toFixed(1) + ' ms（双轨扫描 ' + (ts.scan ? ts.scan.scanMs.toFixed(1) : '–') + ' ms）· 24 班逐一对回门牌';
    }

    function selectShift(id, keepScroll) {
      selectedShiftId = id;
      document.querySelectorAll('.crew-row').forEach((tr) => tr.classList.toggle('selected', tr.dataset.shift === id));
      document.querySelectorAll('.tl-mark[data-shift], .tl-band[data-shift]').forEach((n) => {
        n.classList.toggle('tl-selected', n.dataset.shift === id);
      });
      const tr = rowEls.get(id);
      if (tr && !keepScroll) tr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      if (tr) tr.focus({ preventScroll: true });
    }

    // ---- 动作 -------------------------------------------------------------
    async function runReview() {
      if (busy) return lastTimesheet;
      busy = true;
      btnReview.disabled = true;
      try {
        const ts = await service.queryDay(currentDate());
        renderAll(ts);
        return ts;
      } finally {
        busy = false;
        btnReview.disabled = false;
      }
    }

    async function doSupplement(shiftId) {
      if (busy) return;
      busy = true;
      try {
        const result = service.supplementSign(currentDate(), { shiftId: shiftId, signer: '班长补签' });
        lastChanged = result.changedShiftIds;
        globalThis.CrewApp.lastChanged = lastChanged;
        const ts = result.timesheet;
        lastTimesheet = ts;

        // 只替换目标班次的行与明细行（其余 23 行 DOM 不动）
        const r = ts.rows.find((x) => x.id === shiftId);
        const oldTr = rowEls.get(shiftId);
        const oldDetail = detailEls.get(shiftId);
        const built = buildRow(r);
        if (oldTr) oldTr.replaceWith(built.tr);
        if (oldDetail) oldDetail.remove();
        // buildRow 会再次登记 map；把新明细插到主行之后
        built.tr.after(built.detail);

        // 时间轴：移除“缺签”占位，追加真实补签标记（其他标记不动）
        const placeholder = laneSign.querySelector('[data-missing-sign="' + shiftId + '"]');
        if (placeholder) placeholder.remove();
        if (r.handover) {
          const m = el('button', 'tl-mark tl-sign tl-sign-supp');
          m.type = 'button';
          m.style.left = pctOf(ts, r.planEndMs + r.handover.offsetMs) + '%';
          m.textContent = '签·补';
          m.dataset.supplemental = '1';
          m.title = shiftId + ' 补签交班 ' + r.handover.clock + '（' + r.handover.signer + '）';
          markShift(m, shiftId);
          laneSign.appendChild(m);
        }

        renderSummary(ts);
        renderUnresolved(ts);
        tableNote.textContent = '补签完成：指纹比对显示仅 ' + result.changedShiftIds.join('、')
          + ' 班次发生变化，其余 23 班结果保持不变';
        const freshTr = rowEls.get(shiftId);
        if (freshTr) {
          freshTr.classList.add('row-changed');
          setTimeout(() => freshTr.classList.remove('row-changed'), 2400);
        }
        selectShift(shiftId);
        return result;
      } finally {
        busy = false;
      }
    }

    async function runConcurrencyCheck() {
      if (busy) return;
      busy = true;
      btnConcurrency.disabled = true;
      setPerf('十人并发查询同一天 · 300 万采样：构建与首表计算中…');
      await new Promise((resolve) => setTimeout(resolve, 40));
      try {
        const date = currentDate();
        const t0 = performance.now();
        const promises = Array.from({ length: Review.constants.CONCURRENT_USERS }, () =>
          service.queryDay(date, { sampleCount: Review.constants.SAMPLE_TARGET }));
        let firstMs = null;
        promises.forEach((p) => p.then(() => { if (firstMs === null) firstMs = performance.now() - t0; }));
        const all = await Promise.all(promises);
        const wallMs = performance.now() - t0;
        const fpSet = new Set(all.map((ts) => Review.fingerprint(ts.rows.map((r) => r.fingerprint))));
        const consistent = fpSet.size === 1 && all.every((ts) => ts.rows.length === 24);
        const pass = firstMs <= Review.constants.QUERY_SLA_MS && consistent;
        setPerf(
          Review.constants.CONCURRENT_USERS + ' 人并发同日 · 300 万采样：首张完整工时表 ' + firstMs.toFixed(0)
          + ' ms（预算 ' + Review.constants.QUERY_SLA_MS + '）；全部返回 ' + wallMs.toFixed(0)
          + ' ms；10 份结果一致=' + consistent + ' → ' + (pass ? '通过' : '未通过'),
          pass ? 'pass' : 'fail'
        );
        globalThis.CrewApp.lastConcurrency = { firstMs, wallMs, consistent, pass };
      } catch (e) {
        setPerf('并发自检失败：' + (e && e.message ? e.message : String(e)), 'fail');
      } finally {
        busy = false;
        btnConcurrency.disabled = false;
      }
    }

    function runScaleCheck() {
      if (busy) return;
      busy = true;
      btnScale.disabled = true;
      setPerf('构建 300 万采样 DTR 日带并单遍复核…');
      setTimeout(() => {
        try {
          const ds = Data.buildCrewDay({ sampleCount: Review.constants.SAMPLE_TARGET });
          const t0 = performance.now();
          const ts = Review.buildTimesheet(ds);
          const ms = performance.now() - t0;
          const pass = ms <= Review.constants.QUERY_SLA_MS && ts.summary.sampleCount === Review.constants.SAMPLE_TARGET;
          setPerf('300 万采样单遍复核：' + ms.toFixed(0) + ' ms（扫描 ' + ts.scan.scanMs.toFixed(0)
            + ' ms）· 24 班 · 待核 ' + ts.summary.pendingCount + ' 班 → ' + (pass ? '通过（≤2000ms）' : '未通过'),
            pass ? 'pass' : 'fail');
          globalThis.CrewApp.lastScale = { ms, scanMs: ts.scan.scanMs, pass, sampleCount: ts.summary.sampleCount };
        } catch (e) {
          setPerf('规模自检失败：' + (e && e.message ? e.message : String(e)), 'fail');
        } finally {
          busy = false;
          btnScale.disabled = false;
        }
      }, 40);
    }

    // ---- 事件绑定 ---------------------------------------------------------
    btnReview.addEventListener('click', () => { runReview().catch(() => {}); });
    btnConcurrency.addEventListener('click', () => { runConcurrencyCheck().catch(() => {}); });
    btnScale.addEventListener('click', () => { runScaleCheck(); });
    dateInput.addEventListener('change', () => { runReview().catch(() => {}); });

    const api = {
      version: '1.0.0',
      mount: mountCrewApp,
      getTimesheet: () => lastTimesheet,
      getService: () => service,
      review: (date) => { if (date) dateInput.value = date; return runReview(); },
      supplement: (shiftId) => doSupplement(shiftId),
      runConcurrencyCheck,
      runScaleCheck,
      selectShift,
      core: Review,
      data: Data,
      lastChanged: null,
      lastConcurrency: null,
      lastScale: null
    };
    globalThis.CrewApp = api;

    // 打开页面即呈现规定的 24 班复核表
    runReview().catch((e) => {
      setPerf('初始复核失败：' + (e && e.message ? e.message : String(e)), 'fail');
    });
    return api;
  }

  return { mountCrewApp };
});
