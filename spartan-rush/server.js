/* Spartan Rush server — Node built-ins only (http, fs, path, https).
 * Serves ./public and a leaderboard API backed by Azure Table Storage,
 * authenticated with the App Service managed identity. Falls back to
 * in-memory scores when no identity endpoint is available (local dev). */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const ACCOUNT = process.env.STORAGE_ACCOUNT || 'hhxspartanrushsa';
const TABLE = process.env.SCORES_TABLE || 'scores';
const TABLE_HOST = `${ACCOUNT}.table.core.windows.net`;
const PUB = path.join(__dirname, 'public');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

// ---------- managed identity token (App Service MSI endpoint) ----------
let tokCache = { token: null, exp: 0 };
function getToken() {
  return new Promise((resolve, reject) => {
    if (tokCache.token && Date.now() < tokCache.exp - 120000) return resolve(tokCache.token);
    const ep = process.env.IDENTITY_ENDPOINT, hd = process.env.IDENTITY_HEADER;
    if (!ep || !hd) return reject(new Error('no-managed-identity'));
    const u = new URL(ep);
    u.searchParams.set('api-version', '2019-08-01');
    u.searchParams.set('resource', 'https://storage.azure.com/');
    const mod = u.protocol === 'https:' ? https : http;
    mod.get(u, { headers: { 'X-IDENTITY-HEADER': hd } }, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(b);
          if (!j.access_token) return reject(new Error('token-response: ' + b.slice(0, 200)));
          tokCache = { token: j.access_token, exp: Number(j.expires_on) * 1000 };
          resolve(j.access_token);
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function tableReq(method, pathq, body) {
  return getToken().then(token => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request({
      host: TABLE_HOST, method, path: pathq,
      headers: {
        Authorization: `Bearer ${token}`,
        'x-ms-version': '2020-12-06',
        'x-ms-date': new Date().toUTCString(),
        Accept: 'application/json;odata=nometadata',
        DataServiceVersion: '3.0;NetFx',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(b ? JSON.parse(b) : null);
        else reject(new Error(`table ${res.statusCode}: ${b.slice(0, 300)}`));
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  }));
}

// ---------- scores ----------
const memScores = []; // local-dev fallback
const NAME_RE = /^[\p{L}\p{N} _.\-!]{1,20}$/u;
const TIERS = new Set(['Sprint', 'Super', 'Beast']);
const MAX_DIST = 100000;

function rowKeyFor(distance) {
  return `${String(99999999 - distance).padStart(8, '0')}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

async function topScores() {
  try {
    const q = `/${TABLE}()?$filter=${encodeURIComponent("PartitionKey eq 'global'")}&$top=20`;
    const j = await tableReq('GET', q);
    return (j.value || []).map(e => ({ name: e.name, distance: e.distance, tier: e.tier, trifecta: e.trifecta === true }));
  } catch (e) {
    if (e.message === 'no-managed-identity') {
      return memScores.slice().sort((a, b) => b.distance - a.distance).slice(0, 20);
    }
    throw e;
  }
}

async function addScore(s) {
  const entity = {
    PartitionKey: 'global', RowKey: rowKeyFor(s.distance),
    name: s.name, distance: s.distance, tier: s.tier, trifecta: !!s.trifecta,
    createdAt: new Date().toISOString(),
  };
  try { await tableReq('POST', `/${TABLE}`, entity); }
  catch (e) {
    if (e.message === 'no-managed-identity') memScores.push(s);
    else throw e;
  }
}

// ---------- rate limiting ----------
const hits = new Map(); // ip -> timestamps
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 10; // max 10 submissions/min/IP
}

// ---------- http ----------
function json(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/scores' && req.method === 'GET') {
      return json(res, 200, await topScores());
    }
    if (url.pathname === '/api/scores' && req.method === 'POST') {
      const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
      if (limited(ip)) return json(res, 429, { error: 'slow down, Spartan' });
      let body = '';
      req.on('data', c => { body += c; if (body.length > 2048) req.destroy(); });
      req.on('end', async () => {
        try {
          const s = JSON.parse(body);
          const name = String(s.name || '').trim();
          const distance = Math.floor(Number(s.distance));
          const tier = String(s.tier || '');
          if (!NAME_RE.test(name) || !Number.isFinite(distance) || distance < 1 || distance > MAX_DIST || !TIERS.has(tier)) {
            return json(res, 400, { error: 'invalid score' });
          }
          await addScore({ name, distance, tier, trifecta: s.trifecta === true });
          json(res, 201, { ok: true });
        } catch (e) { json(res, 400, { error: 'bad request' }); }
      });
      return;
    }
    // static
    let p = path.normalize(url.pathname).replace(/^(\.\.[/\\])+/, '');
    if (p === '/' || p === '\\') p = '/index.html';
    const file = path.join(PUB, p);
    if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    console.error(e);
    json(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, () => console.log(`Spartan Rush listening on :${PORT} (storage: ${ACCOUNT}/${TABLE})`));
