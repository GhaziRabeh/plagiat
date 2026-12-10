'use strict';
// HTTP service for the app's SIMILARITY_API_URL setting.
//
//   POST /check            multipart/form-data: file (PDF), paperId, title, keywords, event
//                          or raw application/pdf body with the same fields as query parameters
//   POST /check/event      JSON { event }: compare all stored papers of an event with each other
//   DELETE /papers/:event/:paperId   forget a stored paper (withdrawn submission)
//   GET  /health
//   GET  /                 test page (upload a PDF in the browser)
//   GET  /docs             API documentation with "Try it" (spec: GET /openapi.json)
//
// Auth: "Authorization: Bearer <SIMILARITY_API_KEY>" or "x-api-key: <key>" (required if the key is set).

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const Busboy = require('busboy');
const { checkPaper } = require('./check');
const { checkWithinEvent } = require('./similarity');
const store = require('./store');

const PORT = Number(process.env.PORT || 4100);
const API_KEY = (process.env.SIMILARITY_API_KEY || '').trim();
const MAX_BYTES = Number(process.env.MAX_PDF_MB || 40) * 1024 * 1024;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// The test page runs without a key, but only from this computer (loopback, no proxy in between).
function isLocal(req) {
  const ip = req.socket.remoteAddress || '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-forwarded-for'] && !req.headers['forwarded'];
}

function authorized(req) {
  if (!API_KEY) return true;
  if (process.env.LOCAL_NO_KEY !== 'false' && isLocal(req)) return true;
  const header = req.headers.authorization || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-api-key'] || '');
  const a = Buffer.from(String(given).trim());
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}


function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BYTES) { reject(Object.assign(new Error('File too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}


function readMultipart(req) {
  return new Promise((resolve, reject) => {
    const fields = {};
    let pdf = null;
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { fileSize: MAX_BYTES, files: 1 } });
    } catch (e) {
      return reject(Object.assign(e, { status: 400 }));
    }
    bb.on('field', (name, val) => { fields[name] = val; });
    bb.on('file', (_name, stream) => {
      const chunks = [];
      stream.on('data', c => chunks.push(c));
      stream.on('limit', () => reject(Object.assign(new Error('File too large'), { status: 413 })));
      stream.on('end', () => { pdf = Buffer.concat(chunks); });
    });
    bb.on('close', () => resolve({ fields, pdf }));
    bb.on('error', reject);
    req.pipe(bb);
  });
}



function parseKeywords(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  try { const j = JSON.parse(v); if (Array.isArray(j)) return j; } catch { /* comma list */ }
  return String(v).split(/[,;]/).map(s => s.trim()).filter(Boolean);
}

async function handleCheck(req, res, url) {
  const type = req.headers['content-type'] || '';
  let fields;
  let pdf;
  if (type.startsWith('multipart/form-data')) {
    ({ fields, pdf } = await readMultipart(req));
  } else {
    fields = Object.fromEntries(url.searchParams);
    pdf = await readRaw(req);
  }
  if (!pdf || pdf.length === 0) return send(res, 400, { error: 'No PDF received (field "file" or raw body)' });
  if (pdf.subarray(0, 5).toString() !== '%PDF-') return send(res, 415, { error: 'File is not a PDF' });

  const result = await checkPaper(
    {
      id: fields.paperId || fields.paper_id || fields.id,
      title: fields.title,
      keywords: parseKeywords(fields.keywords),
      pdf,
    },
    {
      event: fields.event || fields.slug || 'default',
      external: fields.external !== 'false',
    },
  );
  send(res, 200, result);
}


async function handleEvent(req, res) {
  const body = JSON.parse((await readRaw(req)).toString() || '{}');
  const papers = Object.values(store.loadEvent(body.event || 'default'));
  send(res, 200, { event: body.event || 'default', papers: papers.length, pairs: checkWithinEvent(papers) });
}



// Public pages (no key): the test page, the API documentation and its OpenAPI spec.
const HTML = 'text/html; charset=utf-8';
const PAGES = {
  '/': ['index.html', HTML],
  '/index.html': ['index.html', HTML],
  '/docs': ['docs.html', HTML],
  '/openapi.json': ['openapi.json', 'application/json; charset=utf-8'],
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const page = req.method === 'GET' && PAGES[url.pathname];
    if (page) {
      res.writeHead(200, { 'Content-Type': page[1] });
      return fs.createReadStream(path.join(__dirname, '..', 'public', page[0])).pipe(res);
    }
    if (!authorized(req)) return send(res, 401, { error: 'Unauthorized' });

    if (req.method === 'POST' && (url.pathname === '/check' || url.pathname === '/')) return await handleCheck(req, res, url);
    if (req.method === 'POST' && url.pathname === '/check/event') return await handleEvent(req, res);

    const del = url.pathname.match(/^\/papers\/([^/]+)\/([^/]+)$/);
    if (req.method === 'DELETE' && del) {
      const removed = store.removePaper(decodeURIComponent(del[1]), decodeURIComponent(del[2]));
      return send(res, removed ? 200 : 404, { removed });
    }
    send(res, 404, { error: 'Not found' });
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message });
  }
});

if (require.main === module) {
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use: the service is probably already running.\n` +
        `Stop the other instance, or set another PORT in .env.`);
      process.exit(1);
    }
    throw e;
  });
  server.listen(PORT, () => {
    console.log(`Similarity service on http://localhost:${PORT}`);
    if (!API_KEY) console.warn('Warning: SIMILARITY_API_KEY is not set, the service accepts any caller.');
  });
}

module.exports = { server };
