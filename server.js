/*!
 * 零依赖静态服务器：npm start 后访问 http://127.0.0.1:${PORT||8080}/
 * 也可以直接用浏览器打开 index.html（全部脚本为经典脚本，file:// 可用）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleCrewApi } = require('./src/crew-api.js');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.dtr': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + path.basename(filePath));
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Content-Length': data.length
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/api/')) {
      const handled = await handleCrewApi(req, res, pathname, url);
      if (handled) return;
    }
    if (pathname === '/') pathname = '/index.html';
    const resolved = path.normalize(path.join(ROOT, pathname));
    if (resolved !== ROOT && !resolved.startsWith(ROOT + path.sep)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    fs.stat(resolved, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }
      sendFile(res, resolved);
    });
  } catch (e) {
    res.writeHead(400); res.end('Bad Request');
  }
});

server.listen(PORT, HOST, () => {
  console.log('双轨仪表回放窗已启动: http://127.0.0.1:' + PORT + '/  (host ' + HOST + ')');
  console.log('班组工时复核: http://127.0.0.1:' + PORT + '/crew.html ；API: /api/crew/timesheet');
});

function shutdown() { server.close(() => process.exit(0)); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
