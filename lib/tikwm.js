// One shared, fair queue for every call to the free tikwm API.
//
// tikwm allows 1 request per second for our whole server (it sees one IP, Render's), so
// visitors who arrive together used to fail with "Free Api Limit: 1 request/second".
// Here:
//   - calls start at least TIKWM_INTERVAL_MS apart (1100 ms by default);
//   - visitors take turns (round robin by IP), so one person pasting a whole profile
//     cannot hold everybody else back, and may only queue TIKWM_PER_IP links (5) at once;
//   - the same link asked twice (analysis, then photos, then download) is answered from a
//     5-minute cache, and identical calls in flight share one request;
//   - a "Free Api Limit" answer is put back at the front of the line and tried again;
//   - a caller can say how long it is ready to wait (maxWaitMs): if the line is longer,
//     it gets a BUSY error at once and can use another source (yt-dlp) instead.
'use strict';

const axios = require('axios');
const { AsyncLocalStorage } = require('async_hooks');
const { clientIp } = require('./limits');

const INTERVAL = Math.max(500, Number(process.env.TIKWM_INTERVAL_MS) || 1100);
const PER_IP = Math.max(1, Number(process.env.TIKWM_PER_IP) || 5);
const CACHE_MS = 5 * 60 * 1000;
const MAX_TRIES = 3;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const als = new AsyncLocalStorage();
const queues = new Map();      // ip -> [job]
let turn = [];                 // round-robin order of ips with waiting jobs
let nextStart = 0;             // earliest time the next call may start
let timer = null;
const cache = new Map();       // key -> { at, data }
const inflight = new Map();    // key -> Promise
const counters = { calls: 0, limited: 0, busy: 0, cached: 0 };

// Express middleware: remembers the visitor's IP for calls made while serving this request
function middleware(req, res, next) {
    als.run({ ip: clientIp(req) }, next);
}

function waiting() {
    let n = 0;
    for (const q of queues.values()) n += q.length;
    return n;
}

function busyError(msg) {
    counters.busy++;
    return Object.assign(new Error(msg || 'TikTok downloads are busy right now. Please try again in a few seconds.'), { status: 503, code: 'TIKWM_BUSY' });
}

function schedule() {
    if (timer || !turn.length) return;
    timer = setTimeout(tick, Math.max(0, nextStart - Date.now()));
}

function tick() {
    timer = null;
    if (Date.now() < nextStart) return schedule();   // a "limit" answer pushed the next start back
    // drop jobs whose caller stopped waiting
    const now = Date.now();
    for (const [ip, q] of queues) {
        for (let i = q.length - 1; i >= 0; i--) {
            if (q[i].deadline < now) { q[i].reject(busyError()); q.splice(i, 1); }
        }
        if (!q.length) { queues.delete(ip); turn = turn.filter((x) => x !== ip); }
    }
    if (!turn.length) return;
    const ip = turn.shift();
    const q = queues.get(ip);
    const job = q.shift();
    if (q.length) turn.push(ip); else queues.delete(ip);
    nextStart = Date.now() + INTERVAL;
    run(job);
    schedule();
}

async function run(job) {
    job.tries++;
    counters.calls++;
    try {
        const r = await axios.get('https://www.tikwm.com/api/', { params: job.params, timeout: 20000, headers: { 'User-Agent': UA } });
        const body = r.data || {};
        if (body.code === 0 && body.data) return job.resolve(body.data);
        const msg = String(body.msg || 'Video not found');
        if (/limit/i.test(msg) && job.tries < MAX_TRIES) {
            counters.limited++;
            // someone else used the quota: back off a little and go first next time
            nextStart = Math.max(nextStart, Date.now() + INTERVAL * 2);
            const q = queues.get(job.ip) || [];
            q.unshift(job);
            queues.set(job.ip, q);
            if (!turn.includes(job.ip)) turn.unshift(job.ip);
            return schedule();
        }
        job.reject(Object.assign(new Error(msg), { status: /limit/i.test(msg) ? 503 : 400 }));
    } catch (e) {
        if (job.tries < MAX_TRIES && !(e.response && e.response.status < 500)) {
            const q = queues.get(job.ip) || [];
            q.unshift(job);
            queues.set(job.ip, q);
            if (!turn.includes(job.ip)) turn.unshift(job.ip);
            return schedule();
        }
        job.reject(e);
    }
}

// get(url, { hd, maxWaitMs }) -> tikwm "data" block
function get(url, opts) {
    opts = opts || {};
    const params = { url };
    if (opts.hd) params.hd = 1;
    const key = (opts.hd ? 'hd|' : '|') + url;

    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) { counters.cached++; return Promise.resolve(hit.data); }
    if (inflight.has(key)) return inflight.get(key);

    const store = als.getStore();
    const ip = (store && store.ip) || 'server';
    const maxWait = opts.maxWaitMs || 30000;
    const ahead = waiting();
    const eta = Math.max(0, nextStart - Date.now()) + ahead * INTERVAL;
    if (eta > maxWait) return Promise.reject(busyError());
    const mine = queues.get(ip) || [];
    if (mine.length >= PER_IP) {
        return Promise.reject(busyError('Too many TikTok links at once. Please wait a few seconds between links.'));
    }

    const p = new Promise((resolve, reject) => {
        const job = { params, ip, tries: 0, deadline: Date.now() + maxWait, resolve, reject };
        mine.push(job);
        queues.set(ip, mine);
        if (!turn.includes(ip)) turn.push(ip);
        schedule();
    }).then((data) => {
        cache.set(key, { at: Date.now(), data });
        if (cache.size > 500) cache.delete(cache.keys().next().value);
        return data;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
}

function status() {
    return Object.assign({ waiting: waiting(), visitors: queues.size, intervalMs: INTERVAL }, counters);
}

module.exports = { get, middleware, status, _test: { queues, cache } };
