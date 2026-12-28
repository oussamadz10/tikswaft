// Anonymous usage / error counters for the daily report (GET /api/media/report).
// No links, no IPs, no user data: only platform, step, outcome, timing and a short error text.
// Kept in memory: counts restart from zero after a deploy or restart ("since" says when).
'use strict';

const { detectPlatform } = require('./resolvers');

const STARTED = new Date();
const totals = {};            // "step|platform" -> { ok, fail, ms }
const hours = new Map();      // "YYYY-MM-DDTHH" (UTC) -> { ok, fail }
const errors = [];            // last 40 failures
const MAX_ERRORS = 40;

function clean(text) {
    return String(text || '')
        .replace(/https?:\/\/\S+/gi, '[link]')
        .replace(/[A-Za-z0-9_-]{32,}/g, '[id]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
}

function stepOf(path) {
    if (/\/api\/media\/info/.test(path)) return 'analyze';
    if (/\/api\/media\/prepare/.test(path)) return 'download';
    if (/\/api\/ai\/transcribe/.test(path)) return 'ai';
    return null;
}

function record(step, platform, ok, ms, status, message, type) {
    const key = step + '|' + (platform || 'unknown');
    const t = totals[key] || (totals[key] = { ok: 0, fail: 0, ms: 0 });
    if (ok) t.ok++; else t.fail++;
    t.ms += ms;
    const h = new Date().toISOString().slice(0, 13);
    const b = hours.get(h) || { ok: 0, fail: 0 };
    if (ok) b.ok++; else b.fail++;
    hours.set(h, b);
    while (hours.size > 72) hours.delete(hours.keys().next().value);
    if (!ok) {
        errors.push({ at: new Date().toISOString(), step, platform: platform || 'unknown', type: type || undefined, status, ms, error: clean(message) });
        if (errors.length > MAX_ERRORS) errors.shift();
    }
}

// Express middleware for the analyze / download / AI routes
function middleware(req, res, next) {
    const step = stepOf(req.originalUrl || req.url);
    if (!step || req.method !== 'POST') return next();
    const start = Date.now();
    const json = res.json.bind(res);
    res.json = (body) => {
        if (body && body.success === false && !res.locals.statsError) res.locals.statsError = body.error;
        return json(body);
    };
    res.on('finish', () => {
        try {
            const url = String((req.body && req.body.url) || '');
            const ok = res.statusCode < 400;
            record(step, detectPlatform(url), ok, Date.now() - start, res.statusCode,
                res.locals.statsDetail || res.locals.statsError || ('HTTP ' + res.statusCode),
                req.body && typeof req.body.type === 'string' ? req.body.type.slice(0, 12) : undefined);
        } catch (e) { /* never break a request for stats */ }
    });
    next();
}

function report(extra) {
    const byPlatform = {};
    for (const [key, t] of Object.entries(totals)) {
        const [step, platform] = key.split('|');
        const p = byPlatform[platform] || (byPlatform[platform] = {});
        const n = t.ok + t.fail;
        p[step] = { ok: t.ok, fail: t.fail, successRate: n ? Math.round((t.ok / n) * 100) + '%' : null, avgSeconds: n ? Math.round(t.ms / n / 100) / 10 : null };
    }
    return Object.assign({
        success: true,
        since: STARTED.toISOString(),
        now: new Date().toISOString(),
        note: 'Counts restart at each deploy/restart. Times are UTC.',
        byPlatform,
        byHourUTC: Object.fromEntries([...hours.entries()].slice(-48)),
        recentErrors: errors.slice().reverse()
    }, extra || {});
}

module.exports = { middleware, record, report, clean };
