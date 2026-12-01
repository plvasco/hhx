/* HHX Spend Dashboard server — Node built-ins only.
 * Proxies Azure Cost Management / Advisor / Budgets APIs using the App Service
 * managed identity (ARM audience). Responses cached in memory (TTL 1h) per
 * Microsoft Cost Management API rate-limit guidance. */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
// Allowlisted subscriptions selectable from the UI dropdown
const SUBS = [
  { id: 'c27ccbbe-53a7-4b61-9441-b26f22f791ba', name: 'HHX Azure EA' },
  { id: '93ab1373-7e81-40e4-8112-2fb80693cfff', name: 'HHX Azure Subscription' },
];
const CACHE_TTL_MS = 60 * 60 * 1000;
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

// ---------- managed identity token (ARM audience) ----------
let tok = { v: null, exp: 0 };
function getToken() {
  return new Promise((resolve, reject) => {
    if (tok.v && Date.now() < tok.exp - 120000) return resolve(tok.v);
    const ep = process.env.IDENTITY_ENDPOINT, hd = process.env.IDENTITY_HEADER;
    if (!ep || !hd) return reject(new Error('no-managed-identity'));
    const u = new URL(ep);
    u.searchParams.set('api-version', '2019-08-01');
    u.searchParams.set('resource', 'https://management.azure.com/');
    (u.protocol === 'https:' ? https : http).get(u, { headers: { 'X-IDENTITY-HEADER': hd } }, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => {
        try {
          const j = JSON.parse(b);
          if (!j.access_token) return reject(new Error('token: ' + b.slice(0, 160)));
          tok = { v: j.access_token, exp: Number(j.expires_on) * 1000 };
          resolve(j.access_token);
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function arm(method, pathq, body) {
  return getToken().then(token => new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = https.request({
      host: 'management.azure.com', method, path: pathq,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      let b = '';
      res.on('data', c => (b += c));
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(b ? JSON.parse(b) : null);
        else reject(new Error(`arm ${res.statusCode} ${pathq.split('?')[0]}: ${b.slice(0, 240)}`));
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  }));
}

// ---------- cost queries ----------
const AGG = { totalCost: { name: 'Cost', function: 'Sum' } };
const iso = d => d.toISOString().slice(0, 10);

function costQuery(sub, dataset, timeframe, timePeriod) {
  const body = { type: 'ActualCost', timeframe, dataset };
  if (timePeriod) body.timePeriod = timePeriod;
  return armRetry('POST', `/subscriptions/${sub}/providers/Microsoft.CostManagement/query?api-version=2023-11-01`, body);
}
// Cost Management throttles aggressively: retry 429s with generous backoff
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function armRetry(method, pathq, body) {
  for (let attempt = 0; ; attempt++) {
    try { return await arm(method, pathq, body); }
    catch (e) {
      if (!/arm 429/.test(e.message) || attempt >= 6) throw e;
      await sleep(Math.min(20000 * (attempt + 1), 60000));
    }
  }
}
// serialize dashboard builds — parallel subscription builds share one rate-limit bucket
let buildQueue = Promise.resolve();
function enqueueBuild(fn) {
  const p = buildQueue.then(fn, fn);
  buildQueue = p.catch(() => {});
  return p;
}
function rowsOf(j) {
  const cols = (j.properties.columns || []).map(c => c.name);
  return (j.properties.rows || []).map(r => Object.fromEntries(r.map((v, i) => [cols[i], v])));
}

async function buildDashboard(sub) {
  const now = new Date();
  const from30 = new Date(now); from30.setDate(now.getDate() - 29);
  const eom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
  const win30 = { from: iso(from30), to: iso(now) };
  const out = { subscription: sub, generatedAt: now.toISOString(), currency: null, errors: {} };

  const tasks = {
    daily: async () => {
      const j = await costQuery(sub, { granularity: 'Daily', aggregation: AGG }, 'Custom', win30);
      out.daily = rowsOf(j).map(r => ({ date: String(r.UsageDate), cost: +(+r.Cost).toFixed(2) }));
      out.currency = out.currency || (rowsOf(j)[0] || {}).Currency || null;
    },
    // 6-month trend for seasonality visibility
    monthly: async () => {
      const from6 = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));
      const j = await costQuery(sub, { granularity: 'Monthly', aggregation: AGG }, 'Custom', { from: iso(from6), to: iso(now) });
      out.monthly = rowsOf(j)
        .map(r => ({ month: String(r.BillingMonth || r.UsageDate).slice(0, 7), cost: +(+r.Cost).toFixed(2) }))
        .sort((a, b) => a.month.localeCompare(b.month));
    },
    byService: async () => {
      const j = await costQuery(sub, { granularity: 'None', aggregation: AGG, grouping: [{ type: 'Dimension', name: 'ServiceName' }] }, 'Custom', win30);
      out.byService = rowsOf(j).map(r => ({ name: r.ServiceName || '(unknown)', cost: +(+r.Cost).toFixed(2) })).sort((a, b) => b.cost - a.cost);
    },
    byRg: async () => {
      const j = await costQuery(sub, { granularity: 'None', aggregation: AGG, grouping: [{ type: 'Dimension', name: 'ResourceGroup' }] }, 'Custom', win30);
      out.byRg = rowsOf(j).map(r => ({ name: r.ResourceGroup || '(none)', cost: +(+r.Cost).toFixed(2) })).sort((a, b) => b.cost - a.cost);
    },
    // resource-level drill-down: which exact resources cost the most
    topResources: async () => {
      const j = await costQuery(sub, { granularity: 'None', aggregation: AGG, grouping: [{ type: 'Dimension', name: 'ResourceId' }] }, 'Custom', win30);
      out.topResources = rowsOf(j)
        .map(r => {
          const id = String(r.ResourceId || '');
          const parts = id.split('/');
          return {
            name: parts[parts.length - 1] || '(unattributed)',
            type: parts.length > 7 ? parts.slice(6, parts.length - 1).join('/').replace(/^microsoft\./i, '') : '',
            rg: (id.match(/resourcegroups\/([^/]+)/i) || [])[1] || '',
            cost: +(+r.Cost).toFixed(2),
          };
        })
        .sort((a, b) => b.cost - a.cost)
        .slice(0, 10);
    },
    mtd: async () => {
      const j = await costQuery(sub, { granularity: 'None', aggregation: AGG }, 'MonthToDate');
      out.mtd = +((rowsOf(j)[0] || {}).Cost || 0).toFixed(2);
    },
    lastMonth: async () => {
      // EA offers reject timeframe 'TheLastMonth' — use an explicit range
      const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
      const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
      const j = await costQuery(sub, { granularity: 'None', aggregation: AGG }, 'Custom', { from: iso(first), to: iso(last) });
      out.lastMonth = +((rowsOf(j)[0] || {}).Cost || 0).toFixed(2);
    },
    forecast: async () => {
      const j = await armRetry('POST', `/subscriptions/${sub}/providers/Microsoft.CostManagement/forecast?api-version=2023-11-01`, {
        type: 'ActualCost', timeframe: 'Custom',
        timePeriod: { from: iso(now), to: iso(eom) },
        dataset: { granularity: 'Daily', aggregation: AGG },
        includeActualCost: false, includeFreshPartialCost: false,
      });
      out.forecastRemaining = +rowsOf(j).reduce((s, r) => s + (+r.Cost || 0), 0).toFixed(2);
    },
    budgets: async () => {
      const j = await arm('GET', `/subscriptions/${sub}/providers/Microsoft.Consumption/budgets?api-version=2023-05-01`);
      out.budgets = (j.value || []).map(b => ({
        name: b.name, amount: b.properties.amount, timeGrain: b.properties.timeGrain,
        spent: b.properties.currentSpend ? +(+b.properties.currentSpend.amount).toFixed(2) : null,
      }));
    },
    advisor: async () => {
      const j = await arm('GET', `/subscriptions/${sub}/providers/Microsoft.Advisor/recommendations?api-version=2023-01-01&$filter=${encodeURIComponent("Category eq 'Cost'")}`);
      out.advisor = (j.value || []).slice(0, 10).map(r => ({
        problem: r.properties.shortDescription && r.properties.shortDescription.problem,
        solution: r.properties.shortDescription && r.properties.shortDescription.solution,
        impact: r.properties.impact,
        resource: r.properties.impactedValue,
        savings: r.properties.extendedProperties && (r.properties.extendedProperties.annualSavingsAmount || r.properties.extendedProperties.savingsAmount) || null,
      }));
    },
    // FinOps guide "cut out waste": orphaned resources via Azure Resource Graph
    orphans: async () => {
      const q = `resources
| where (type =~ 'microsoft.compute/disks' and isempty(managedBy))
   or (type =~ 'microsoft.network/publicipaddresses' and isnull(properties.ipConfiguration) and isnull(properties.natGateway))
   or (type =~ 'microsoft.network/networkinterfaces' and isnull(properties.virtualMachine) and isnull(properties.privateEndpoint))
   or (type =~ 'microsoft.web/serverfarms' and toint(properties.numberOfSites) == 0)
| project name, type, resourceGroup, location
| limit 50`;
      const j = await armRetry('POST', `/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01`, { subscriptions: [sub], query: q });
      out.orphans = (j.data || []).map(r => ({ name: r.name, type: r.type.split('/').pop(), rg: r.resourceGroup }));
    },
    // FinOps KPI: tag coverage % — prerequisite for cost allocation/chargeback
    tagCoverage: async () => {
      const q = `resources
| extend isTagged = iif(isnotnull(tags) and tostring(tags) !in ('{}', ''), 1, 0)
| summarize total = count(), tagged = sum(isTagged)`;
      const j = await armRetry('POST', `/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01`, { subscriptions: [sub], query: q });
      const r = (j.data || [])[0] || { total: 0, tagged: 0 };
      out.tagCoverage = { total: r.total, tagged: r.tagged, pct: r.total ? +((r.tagged / r.total) * 100).toFixed(1) : null };
    },
  };

  // run sequentially with spacing — parallel bursts trip Cost Management rate limits
  for (const [k, fn] of Object.entries(tasks)) {
    try { await fn(); } catch (e) { out.errors[k] = e.message; }
    await sleep(1500);
  }
  if (typeof out.mtd === 'number' && typeof out.forecastRemaining === 'number') {
    out.forecastEom = +(out.mtd + out.forecastRemaining).toFixed(2);
  }
  // FinOps guide "real-time monitoring/alerting": flag anomalous daily spikes (z-score > 2)
  if (out.daily && out.daily.length > 7) {
    const costs = out.daily.map(d => d.cost);
    const mean = costs.reduce((a, b) => a + b, 0) / costs.length;
    const std = Math.sqrt(costs.reduce((s, c) => s + (c - mean) ** 2, 0) / costs.length) || 1;
    out.anomalies = out.daily
      .filter(d => (d.cost - mean) / std > 2 && d.cost > 1)
      .map(d => ({ ...d, timesAvg: +(d.cost / (mean || 1)).toFixed(1) }));
  }
  return out;
}

// ---------- cache (per subscription, non-blocking stale-while-revalidate) ----------
const caches = new Map(); // subId -> { at, data, building }
function dashboard(sub) {
  let c = caches.get(sub);
  if (!c) { c = { at: 0, data: null, building: null }; caches.set(sub, c); }
  const fresh = c.data && Date.now() - c.at < CACHE_TTL_MS;
  if (!fresh && !c.building) {
    c.building = enqueueBuild(() => buildDashboard(sub))
      .then(d => {
        // cache partial results briefly so a retry can heal them; full results for the TTL
        const ttl = Object.keys(d.errors).length ? 2 * 60 * 1000 : CACHE_TTL_MS;
        caches.set(sub, { at: Date.now() - (CACHE_TTL_MS - ttl), data: d, building: null });
        return d;
      })
      .catch(e => { console.error('build failed', sub, e.message); c.building = null; });
  }
  // never block the HTTP response on a build: return stale data or a building marker
  if (c.data) return { ready: true, data: c.data, refreshing: !fresh };
  return { ready: false };
}

// ---------- basic auth (credentials from app settings, never in code) ----------
const AUTH_USER = process.env.BASIC_AUTH_USER || '';
const AUTH_PASS = process.env.BASIC_AUTH_PASS || '';
function safeEq(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
function authorized(req) {
  if (!AUTH_USER || !AUTH_PASS) return true; // auth disabled when not configured (local dev)
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  return safeEq(u, AUTH_USER) && safeEq(p.join(':'), AUTH_PASS);
}

// ---------- http ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="HHX Spend Dashboard", charset="UTF-8"', 'Content-Type': 'text/plain' });
      return res.end('Authentication required');
    }
    if (url.pathname === '/api/subscriptions') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
      return res.end(JSON.stringify(SUBS));
    }
    if (url.pathname === '/api/dashboard') {
      const reqSub = url.searchParams.get('sub') || SUBS[0].id;
      const entry = SUBS.find(s => s.id === reqSub);
      if (!entry) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'unknown subscription' })); }
      const st = dashboard(entry.id);
      if (!st.ready) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ building: true }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(st.data));
    }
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
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

server.listen(PORT, () => console.log(`Spend dashboard on :${PORT} (${SUBS.length} subscriptions)`));
