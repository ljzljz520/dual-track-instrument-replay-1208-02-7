/*!
 * CrewApi —— 班组工时复核的零依赖 HTTP API（由 server.js 挂载）。
 *
 *   GET  /api/crew/health
 *   GET  /api/crew/timesheet?date=YYYY-MM-DD[&samples=3000000]
 *        （别名 /api/crew/review、/api/crew/day、/api/timesheet、/api/crew/workhours）
 *   GET  /api/crew/dataset?date=...          （JSON 安全的当日数据集视图）
 *   POST /api/crew/supplement  {date,shiftId,signer?,t?}
 *        （别名 /api/crew/supplement-sign、/api/crew/buqian、/api/crew/sign）
 *
 * 服务内按 (date,sampleCount) 共享数据集与 in-flight 构建，十人并发查询同一天
 * 只做一次重算；补签走 CrewReviewService.supplementSign，只报告变化班次。
 */
'use strict';

const CrewReview = require('./crew-review.js');
const CrewData = require('./crew-data.js');

const DEFAULT_DATE = CrewReview.constants.DEFAULT_DATE;

const service = new CrewReview.CrewReviewService({
  createDataset: (date, q) => CrewData.buildCrewDay({
    date: date || DEFAULT_DATE,
    sampleCount: q && q.sampleCount ? q.sampleCount : undefined
  })
});

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1 << 20) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const TIMESHEET_PATHS = new Set([
  '/api/crew/timesheet', '/api/crew/review', '/api/crew/day',
  '/api/timesheet', '/api/review/timesheet', '/api/crew/workhours'
]);
const SUPPLEMENT_PATHS = new Set([
  '/api/crew/supplement', '/api/crew/supplement-sign',
  '/api/crew/buqian', '/api/crew/sign'
]);

async function handleCrewApi(req, res, pathname, url) {
  if (pathname === '/api/crew/health' || pathname === '/api/health/crew') {
    sendJson(res, 200, { ok: true, module: 'crew-review', defaultDate: DEFAULT_DATE, slaMs: CrewReview.constants.QUERY_SLA_MS });
    return true;
  }

  if (req.method === 'GET' && TIMESHEET_PATHS.has(pathname)) {
    const date = url.searchParams.get('date') || DEFAULT_DATE;
    const samplesRaw = url.searchParams.get('samples') || url.searchParams.get('sampleCount');
    const sampleCount = samplesRaw ? Number(samplesRaw) : 0;
    const ts = await service.queryDay(date, { sampleCount: Number.isFinite(sampleCount) ? sampleCount : 0 });
    sendJson(res, 200, ts);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/crew/dataset') {
    const date = url.searchParams.get('date') || DEFAULT_DATE;
    const entry = service.getEntry(date, { sampleCount: 0 });
    sendJson(res, 200, { ok: true, dataset: CrewData.datasetView(entry.dataset) });
    return true;
  }

  if (req.method === 'POST' && SUPPLEMENT_PATHS.has(pathname)) {
    const body = await readJsonBody(req);
    const date = body.date || DEFAULT_DATE;
    if (!body.shiftId) {
      sendJson(res, 400, { ok: false, error: '缺少 shiftId' });
      return true;
    }
    const result = service.supplementSign(date, {
      shiftId: body.shiftId,
      t: Number.isFinite(Number(body.t)) ? Number(body.t) : undefined,
      signer: body.signer || undefined,
      id: body.id || undefined
    });
    sendJson(res, 200, { ok: true, changedShiftIds: result.changedShiftIds, addedEventId: result.addedEventId, timesheet: result.timesheet });
    return true;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { ok: false, error: '未知 API: ' + pathname });
    return true;
  }
  return false;
}

module.exports = { handleCrewApi, service };
