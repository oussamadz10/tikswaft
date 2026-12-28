// Public download counter: how many videos / audios were downloaded through TikSwaft.
// Shown live on the website through GET /api/stats.
//
// Only successful video, audio, mute and trim downloads count (not photos, thumbnails,
// link analysis or failures). No links, no IPs: just a total and a total per platform.
//
// Storage, so the number survives deploys and restarts (Render's disk is wiped on each one):
//   1. Upstash Redis (free tier) when UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set.
//   2. Otherwise a JSON file at COUNTER_FILE (for example on a Render persistent disk).
//   3. Otherwise memory only: the number restarts at zero after each deploy.
// Increments are added up in memory and written once every COUNTER_FLUSH_SECONDS (30 by default),
// so a busy minute costs one storage request, not one per download.
'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { detectPlatform } = require('./resolvers');

const REDIS_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const FILE = process.env.COUNTER_FILE || '';
const KEY = process.env.COUNTER_KEY || 'tikswaft:downloads';
const FLUSH_MS = Math.max(5, Number(process.env.COUNTER_FLUSH_SECONDS) || 30) * 1000;
const MIN_SHOWN = Math.max(0, Number(process.env.COUNTER_MIN) || 1000);   // the site hides the counter below this
// The home worker (IS_WORKER=1) serves YouTube for the Render server, which already counts those downloads
const IS_WORKER = process.env.IS_WORKER === '1';
const STORE = IS_WORKER ? 'memory' : REDIS_URL && REDIS_TOKEN ? 'redis' : FILE ? 'file' : 'memory';

let saved = { total: 0, byPlatform: {} };   // last value read from / written to the store
let pending = { total: 0, byPlatform: {} }; // counted since the last write
let loaded = STORE === 'memory';
let updatedAt = new Date().toISOString();
let flushing = false;

function redis(commands) {
    return axios.post(REDIS_URL + '/pipeline', commands, {
        headers: { Authorization: 'Bearer ' + REDIS_TOKEN },
        timeout: 8000
    }).then((r) => r.data);
}

function hashToObject(arr) {
    const out = {};
    if (Array.isArray(arr)) for (let i = 0; i + 1 < arr.length; i += 2) out[arr[i]] = Number(arr[i + 1]) || 0;
    return out;
}

async function load() {
    try {
        if (STORE === 'redis') {
            const r = await redis([['GET', KEY], ['HGETALL', KEY + ':platform']]);
            saved = { total: Number(r[0] && r[0].result) || 0, byPlatform: hashToObject(r[1] && r[1].result) };
        } else if (STORE === 'file' && fs.existsSync(FILE)) {
            const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
            saved = { total: Number(j.total) || 0, byPlatform: j.byPlatform && typeof j.byPlatform === 'object' ? j.byPlatform : {} };
        }
        loaded = true;
        console.log('[counter] ' + STORE + ' store, ' + saved.total + ' downloads so far');
    } catch (e) {
        console.warn('[counter] could not read the ' + STORE + ' store: ' + e.message);
        setTimeout(load, 60000).unref();
    }
}

async function flush() {
    if (flushing || !pending.total) return;
    if (!loaded) return;   // never overwrite a stored total we could not read
    flushing = true;
    const batch = pending;
    pending = { total: 0, byPlatform: {} };
    try {
        if (STORE === 'redis') {
            const cmds = [['INCRBY', KEY, String(batch.total)]];
            for (const [p, n] of Object.entries(batch.byPlatform)) cmds.push(['HINCRBY', KEY + ':platform', p, String(n)]);
            const r = await redis(cmds);
            saved.total = Number(r[0] && r[0].result) || saved.total + batch.total;
            Object.keys(batch.byPlatform).forEach((p, i) => {
                saved.byPlatform[p] = Number(r[i + 1] && r[i + 1].result) || (saved.byPlatform[p] || 0) + batch.byPlatform[p];
            });
        } else {
            saved.total += batch.total;
            for (const [p, n] of Object.entries(batch.byPlatform)) saved.byPlatform[p] = (saved.byPlatform[p] || 0) + n;
            if (STORE === 'file') {
                fs.mkdirSync(path.dirname(FILE), { recursive: true });
                const tmp = FILE + '.tmp';
                fs.writeFileSync(tmp, JSON.stringify(saved));
                fs.renameSync(tmp, FILE);
            }
        }
        updatedAt = new Date().toISOString();
    } catch (e) {
        // keep the batch for the next try
        pending.total += batch.total;
        for (const [p, n] of Object.entries(batch.byPlatform)) pending.byPlatform[p] = (pending.byPlatform[p] || 0) + n;
        console.warn('[counter] write failed, will retry: ' + e.message);
    } finally {
        flushing = false;
    }
}

function add(platform) {
    const p = platform || 'unknown';
    pending.total++;
    pending.byPlatform[p] = (pending.byPlatform[p] || 0) + 1;
    if (STORE === 'memory') flush();
}

// Which requests are a finished video/audio download, and for which platform
const TIKTOK_PATHS = /^\/(api\/tiktok\/)?(process-video|mute-video|process-audio|download-video|mute-video-direct|audio-direct|trim-video-direct)$/;
const MEDIA_TYPES = ['video', 'audio', 'mute', 'trim'];

function classify(req) {
    const p = (req.originalUrl || req.url || '').split('?')[0];
    if (TIKTOK_PATHS.test(p)) return 'tiktok';
    if (/^\/(api\/tiktok\/)?instagram-download$/.test(p) && req.method === 'POST') return 'instagram';
    let input = null;
    if (p === '/api/media/prepare' && req.method === 'POST') input = req.body;
    else if (p === '/api/media/direct' && req.method === 'GET') input = req.query;
    if (!input) return null;
    const type = String(input.type || 'video').toLowerCase();
    if (!MEDIA_TYPES.includes(type)) return null;
    return detectPlatform(String(input.url || '')) || 'unknown';
}

function middleware(req, res, next) {
    if (IS_WORKER) return next();
    if (req.method !== 'GET' && req.method !== 'POST') return next();
    // A video player asking for a later part of the same file is not a new download
    const range = String(req.headers.range || '');
    if (range && !/^bytes=0-/.test(range)) return next();
    let platform = null;
    try { platform = classify(req); } catch (e) { platform = null; }
    if (!platform) return next();
    res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 400) add(platform);
    });
    next();
}

function snapshot() {
    const byPlatform = Object.assign({}, saved.byPlatform);
    for (const [p, n] of Object.entries(pending.byPlatform)) byPlatform[p] = (byPlatform[p] || 0) + n;
    const total = saved.total + pending.total;
    return { total, byPlatform, show: loaded && total >= MIN_SHOWN, minShown: MIN_SHOWN, store: STORE, persistent: STORE !== 'memory', updatedAt };
}

if (STORE !== 'memory') {
    load();
    setInterval(flush, FLUSH_MS).unref();
    // Render sends SIGTERM before a deploy replaces the instance: write what is pending first
    process.once('SIGTERM', () => {
        const done = () => process.exit(0);
        flush().then(done, done);
        setTimeout(done, 5000).unref();
    });
}

module.exports = { middleware, snapshot, flush, _test: { classify, add } };
